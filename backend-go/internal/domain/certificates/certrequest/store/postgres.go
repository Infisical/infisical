package store

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/certificates/certrequest/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/pg/sqlfilter"
)

type postgres struct {
	conn pgtx.Conn
}

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

func dbErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query certificate requests").WithErrf("certrequest store %s: %w", op, err)
}

const selectRequest = `SELECT cr.id, cr."createdAt", cr."updatedAt", cr.status, cr."projectId", cr."profileId", p.slug,
	cr."caId", cr."certificateId", cr."approvalRequestId", cr."applicationId", cr."commonName", cr."altNames",
	cr.organization, cr."organizationalUnit", cr.country, cr.state, cr.locality, cr."domainComponents",
	cr."basicConstraints", cr."customExtensions", cr."errorMessage", cr."pendingMessage", cr.metadata,
	c.id, c."serialNumber", c.status, c."deletedAt"
	FROM certificate_requests cr
	LEFT JOIN certificates c ON c.id = cr."certificateId"
	LEFT JOIN pki_certificate_profiles p ON p.id = cr."profileId"`

func scanRequest(row pgx.Row) (*models.Request, error) {
	var r models.Request
	var status string
	var altNames, basicConstraints, customExtensions []byte
	var certID *uuid.UUID
	var certSerial, certStatus *string
	var certDeletedAt *time.Time
	err := row.Scan(&r.ID, &r.CreatedAt, &r.UpdatedAt, &status, &r.ProjectID, &r.ProfileID, &r.ProfileName,
		&r.CaID, &r.CertificateID, &r.ApprovalRequestID, &r.ApplicationID, &r.CommonName, &altNames,
		&r.Organization, &r.OrganizationalUnit, &r.Country, &r.State, &r.Locality, &r.DomainComponents,
		&basicConstraints, &customExtensions, &r.ErrorMessage, &r.PendingMessage, &r.Metadata,
		&certID, &certSerial, &certStatus, &certDeletedAt)
	if err != nil {
		return nil, err
	}
	r.Status = models.Status(status)
	for _, f := range []struct {
		raw []byte
		to  any
	}{{altNames, &r.AltNames}, {basicConstraints, &r.BasicConstraints}, {customExtensions, &r.CustomExtensions}} {
		if len(f.raw) > 0 {
			if err := json.Unmarshal(f.raw, f.to); err != nil {
				return nil, err
			}
		}
	}
	if certID != nil {
		r.Certificate = &models.LinkedCertificate{ID: *certID, DeletedAt: certDeletedAt}
		if certSerial != nil {
			r.Certificate.SerialNumber = *certSerial
		}
		if certStatus != nil {
			r.Certificate.Status = *certStatus
		}
	}
	return &r, nil
}

// byID matches one request and, for a UUID v7 id, names its partition so Postgres opens only that one.
func byID(args *sqlfilter.Args, id uuid.UUID) string {
	cond := `cr.id = ` + args.Bind(id)
	if from, to, ok := models.CreatedAtWindow(id); ok {
		cond += ` AND cr."createdAt" >= ` + args.Bind(from) + ` AND cr."createdAt" < ` + args.Bind(to)
	}
	return cond
}

func jsonOrNil(v any, empty bool) ([]byte, error) {
	if empty {
		return nil, nil
	}
	return json.Marshal(v)
}

func (s *postgres) Create(ctx context.Context, r *models.Request) error {
	if r.CreatedAt.IsZero() {
		r.CreatedAt = time.Now().UTC()
	}
	if r.UpdatedAt.IsZero() {
		r.UpdatedAt = r.CreatedAt
	}
	id, err := uuid.NewV7()
	if err != nil {
		return err
	}
	ms := r.CreatedAt.UnixMilli()
	for i := 0; i < 6; i++ {
		id[i] = byte(ms >> (40 - 8*i))
	}
	r.ID = id
	altNames, err := jsonOrNil(r.AltNames, r.AltNames == nil)
	if err != nil {
		return err
	}
	basicConstraints, err := jsonOrNil(r.BasicConstraints, r.BasicConstraints == nil)
	if err != nil {
		return err
	}
	customExtensions, err := jsonOrNil(r.CustomExtensions, r.CustomExtensions == nil)
	if err != nil {
		return err
	}
	_, err = s.conn.Writer().Exec(ctx, `INSERT INTO certificate_requests (id, "createdAt", "updatedAt", status, "projectId",
		"profileId", "caId", "certificateId", "approvalRequestId", "applicationId", "commonName", "altNames", organization,
		"organizationalUnit", country, state, locality, "domainComponents", "basicConstraints", "customExtensions",
		"errorMessage", "pendingMessage", metadata)
		VALUES (@id, @createdAt, @updatedAt, @status, @projectId, @profileId, @caId, @certificateId, @approvalRequestId,
		@applicationId, @commonName, @altNames, @organization, @organizationalUnit, @country, @state, @locality,
		@domainComponents, @basicConstraints, @customExtensions, @errorMessage, @pendingMessage, @metadata)`,
		pgx.NamedArgs{"id": r.ID, "createdAt": r.CreatedAt, "updatedAt": r.UpdatedAt, "status": string(r.Status),
			"projectId": r.ProjectID, "profileId": r.ProfileID, "caId": r.CaID, "certificateId": r.CertificateID,
			"approvalRequestId": r.ApprovalRequestID, "applicationId": r.ApplicationID, "commonName": r.CommonName,
			"altNames": altNames, "organization": r.Organization, "organizationalUnit": r.OrganizationalUnit,
			"country": r.Country, "state": r.State, "locality": r.Locality, "domainComponents": r.DomainComponents,
			"basicConstraints": basicConstraints, "customExtensions": customExtensions, "errorMessage": r.ErrorMessage,
			"pendingMessage": r.PendingMessage, "metadata": r.Metadata})
	if err != nil {
		return dbErr("Create", err)
	}
	return nil
}

func (s *postgres) FindByID(ctx context.Context, id uuid.UUID) (*models.Request, error) {
	args := sqlfilter.NewArgs(pgx.NamedArgs{})
	r, err := scanRequest(s.conn.Reader(pgtx.Primary).QueryRow(ctx, selectRequest+` WHERE `+byID(args, id), args.Named()))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, dbErr("FindByID", err)
	}
	return r, nil
}

func (s *postgres) ListMetadata(ctx context.Context, id uuid.UUID) ([]models.MetadataEntry, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx,
		`SELECT key, COALESCE(value, '') FROM resource_metadata WHERE "certificateRequestId" = @id ORDER BY "createdAt", id`,
		pgx.NamedArgs{"id": id})
	if err != nil {
		return nil, dbErr("ListMetadata", err)
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (models.MetadataEntry, error) {
		var m models.MetadataEntry
		return m, row.Scan(&m.Key, &m.Value)
	})
	if err != nil {
		return nil, dbErr("ListMetadata", err)
	}
	return out, nil
}

func (q ListQuery) where(args *sqlfilter.Args) string {
	conds := []string{`cr."projectId" = ` + args.Bind(q.ProjectID)}
	if len(q.ProfileIDs) > 0 {
		conds = append(conds, `cr."profileId" = ANY(`+args.Bind(q.ProfileIDs)+`)`)
	}
	if q.ApplicationID != nil {
		conds = append(conds, `cr."applicationId" = `+args.Bind(*q.ApplicationID))
	}
	if q.Search != "" {
		pattern := args.Bind("%" + sqlfilter.EscapeLike(q.Search) + "%")
		conds = append(conds, `(cr."commonName" ILIKE `+pattern+` OR cr."altNames"::text ILIKE `+pattern+`)`)
	}
	if q.Status != nil {
		statuses := []string{}
		for _, st := range q.Status.Matching() {
			statuses = append(statuses, string(st))
		}
		conds = append(conds, `cr.status = ANY(`+args.Bind(statuses)+`)`)
	}
	if q.FromDate != nil {
		conds = append(conds, `cr."createdAt" >= `+args.Bind(*q.FromDate))
	}
	if q.ToDate != nil {
		conds = append(conds, `cr."createdAt" <= `+args.Bind(*q.ToDate))
	}
	for _, m := range q.Metadata {
		cond := `EXISTS (SELECT 1 FROM resource_metadata rm WHERE rm."certificateRequestId" = cr.id AND rm.key = ` + args.Bind(m.Key)
		if m.Value != nil {
			cond += ` AND rm.value = ` + args.Bind(*m.Value)
		}
		conds = append(conds, cond+")")
	}
	if perm := q.Permission.Where(args, "cr"); perm != "" {
		conds = append(conds, perm)
	}
	return ` WHERE ` + strings.Join(conds, " AND ")
}

func (s *postgres) List(ctx context.Context, q ListQuery) ([]*models.Request, error) {
	args := sqlfilter.NewArgs(pgx.NamedArgs{})
	dir := " DESC"
	if q.Ascending {
		dir = " ASC"
	}
	sortBy := q.SortBy
	if sortBy == "" {
		sortBy = SortCreatedAt
	}
	sql := selectRequest + q.where(args) + ` ORDER BY cr.` + sqlfilter.Column(string(sortBy)) + dir + `, cr.id` + dir +
		` OFFSET ` + args.Bind(q.Offset) + ` LIMIT ` + args.Bind(q.Limit)
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, sql, args.Named())
	if err != nil {
		return nil, dbErr("List", err)
	}
	defer rows.Close()
	out := []*models.Request{}
	for rows.Next() {
		r, err := scanRequest(rows)
		if err != nil {
			return nil, dbErr("List", err)
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, dbErr("List", err)
	}
	return out, nil
}

func (s *postgres) Count(ctx context.Context, q ListQuery) (int, error) {
	args := sqlfilter.NewArgs(pgx.NamedArgs{})
	var n int
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT count(*) FROM certificate_requests cr`+q.where(args), args.Named()).Scan(&n)
	if err != nil {
		return 0, dbErr("Count", err)
	}
	return n, nil
}

func (s *postgres) FailIfIn(ctx context.Context, id uuid.UUID, from []models.Status, message string) (*models.Request, error) {
	args := sqlfilter.NewArgs(pgx.NamedArgs{})
	statuses := make([]string, len(from))
	for i, st := range from {
		statuses[i] = string(st)
	}
	tag, err := s.conn.Writer().Exec(ctx, `UPDATE certificate_requests cr SET status = 'failed', "pendingMessage" = NULL,
		"encryptedPrivateKey" = NULL, "errorMessage" = `+args.Bind(message)+`, "updatedAt" = NOW()
		WHERE `+byID(args, id)+` AND cr.status = ANY(`+args.Bind(statuses)+`)`, args.Named())
	if err != nil {
		return nil, dbErr("FailIfIn", err)
	}
	if tag.RowsAffected() == 0 {
		return nil, nil
	}
	return s.FindByID(ctx, id)
}
