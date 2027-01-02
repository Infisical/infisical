package store

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/infisical/api/internal/domain/certificates/externalca/models"
	"github.com/infisical/api/internal/platform/crypto/hashing"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/pg/sqlfilter"
)

// TODO(port): ca-internal. certificate_authorities is shared with internal CAs; move these queries
// behind ca-internal's store once it is ported.
type postgres struct{ conn pgtx.Conn }

// NewPostgres returns the Store backed by certificate_authorities and external_certificate_authorities.
func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const selectCA = `SELECT ca.id, ca."projectId", ca.name, ca.status, ca."enableDirectIssuance", ca."hasDeleteProtection",
	ca."createdAt", ca."updatedAt", ext.id AS "externalId", ext.type, ext."appConnectionId", ext."dnsAppConnectionId",
	ext.configuration, ext.credentials
FROM certificate_authorities ca
JOIN external_certificate_authorities ext ON ext."caId" = ca.id`

type row struct {
	ID                   uuid.UUID  `db:"id"`
	ProjectID            string     `db:"projectId"`
	Name                 string     `db:"name"`
	Status               string     `db:"status"`
	EnableDirectIssuance bool       `db:"enableDirectIssuance"`
	HasDeleteProtection  bool       `db:"hasDeleteProtection"`
	CreatedAt            time.Time  `db:"createdAt"`
	UpdatedAt            time.Time  `db:"updatedAt"`
	ExternalID           uuid.UUID  `db:"externalId"`
	Type                 string     `db:"type"`
	AppConnectionID      *uuid.UUID `db:"appConnectionId"`
	DNSAppConnectionID   *uuid.UUID `db:"dnsAppConnectionId"`
	Configuration        []byte     `db:"configuration"`
	Credentials          []byte     `db:"credentials"`
}

func (r *row) model() (*models.CertificateAuthority, error) {
	var cfg map[string]any
	if len(r.Configuration) > 0 && string(r.Configuration) != "null" {
		if err := json.Unmarshal(r.Configuration, &cfg); err != nil {
			return nil, err
		}
	}
	return models.Restore(&models.Record{
		ID: r.ID, ProjectID: r.ProjectID, Name: r.Name, Status: models.Status(r.Status),
		EnableDirectIssuance: r.EnableDirectIssuance, HasDeleteProtection: r.HasDeleteProtection,
		CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt, ExternalID: r.ExternalID, Type: models.Type(r.Type),
		AppConnectionID: r.AppConnectionID, DNSAppConnectionID: r.DNSAppConnectionID, Configuration: cfg,
		Credentials: r.Credentials,
	}), nil
}

func dbErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query certificate authorities").WithErrf("externalca.%s: %w", op, err)
}

func (s *postgres) FindByName(ctx context.Context, projectID, name string, primary bool) (*NameMatch, error) {
	from := pgtx.Replica
	if primary {
		from = pgtx.Primary
	}
	var m NameMatch
	err := s.conn.Reader(from).QueryRow(ctx, `SELECT ca.id, ext.id IS NOT NULL FROM certificate_authorities ca
		LEFT JOIN external_certificate_authorities ext ON ext."caId" = ca.id
		WHERE ca."projectId" = @projectId AND ca.name = @name LIMIT 1`,
		pgx.NamedArgs{"projectId": projectID, "name": name}).Scan(&m.ID, &m.External)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if err != nil {
		return nil, dbErr("FindByName", err)
	}
	return &m, nil
}

func (s *postgres) FindByID(ctx context.Context, id uuid.UUID, primary bool) (*models.CertificateAuthority, error) {
	from := pgtx.Replica
	if primary {
		from = pgtx.Primary
	}
	rows, err := s.conn.Reader(from).Query(ctx, selectCA+` WHERE ca.id = @id`, pgx.NamedArgs{"id": id})
	if err != nil {
		return nil, dbErr("FindByID", err)
	}
	r, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[row])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if err != nil {
		return nil, dbErr("FindByID", err)
	}
	ca, err := r.model()
	if err != nil {
		return nil, dbErr("FindByID", err)
	}
	return ca, nil
}

func (s *postgres) ListByProject(ctx context.Context, projectID string, typ models.Type) ([]*models.CertificateAuthority, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx,
		selectCA+` WHERE ca."projectId" = @projectId AND ext.type = @type ORDER BY ca."createdAt" ASC, ca.id ASC`,
		pgx.NamedArgs{"projectId": projectID, "type": string(typ)})
	if err != nil {
		return nil, dbErr("ListByProject", err)
	}
	collected, err := pgx.CollectRows(rows, pgx.RowToStructByName[row])
	if err != nil {
		return nil, dbErr("ListByProject", err)
	}
	out := make([]*models.CertificateAuthority, 0, len(collected))
	for i := range collected {
		ca, err := collected[i].model()
		if err != nil {
			return nil, dbErr("ListByProject", err)
		}
		out = append(out, ca)
	}
	return out, nil
}

func configurationJSON(cfg map[string]any) ([]byte, error) {
	if cfg == nil {
		return nil, nil
	}
	return json.Marshal(cfg)
}

func isUniqueViolation(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == "23505"
}

func (s *postgres) Create(ctx context.Context, ca *models.CertificateAuthority) error {
	rec := ca.Record()
	cfg, err := configurationJSON(rec.Configuration)
	if err != nil {
		return dbErr("Create", err)
	}
	_, err = s.conn.Writer().Exec(ctx, `
		WITH ca AS (
			INSERT INTO certificate_authorities (id, "projectId", name, status, "enableDirectIssuance", "hasDeleteProtection")
			VALUES (@id, @projectId, @name, @status, @enableDirectIssuance, @hasDeleteProtection)
			RETURNING id
		)
		INSERT INTO external_certificate_authorities (id, type, "appConnectionId", "dnsAppConnectionId", "caId", credentials, configuration)
		SELECT @externalId, @type, @appConnectionId, @dnsAppConnectionId, ca.id, @credentials, @configuration::json FROM ca`,
		pgx.NamedArgs{
			"id": rec.ID, "projectId": rec.ProjectID, "name": rec.Name, "status": string(rec.Status),
			"enableDirectIssuance": rec.EnableDirectIssuance, "hasDeleteProtection": rec.HasDeleteProtection,
			"externalId": rec.ExternalID, "type": string(rec.Type), "appConnectionId": rec.AppConnectionID,
			"dnsAppConnectionId": rec.DNSAppConnectionID, "credentials": rec.Credentials, "configuration": cfg,
		})
	if isUniqueViolation(err) {
		return ErrDuplicateName
	}
	if err != nil {
		return dbErr("Create", err)
	}
	return nil
}

func (s *postgres) Update(ctx context.Context, ca *models.CertificateAuthority) error {
	rec := ca.Record()
	cfg, err := configurationJSON(rec.Configuration)
	if err != nil {
		return dbErr("Update", err)
	}
	_, err = s.conn.Writer().Exec(ctx, `
		UPDATE certificate_authorities SET name = @name, status = @status, "hasDeleteProtection" = @hasDeleteProtection,
			"updatedAt" = now()
		WHERE id = @id`,
		pgx.NamedArgs{"id": rec.ID, "name": rec.Name, "status": string(rec.Status), "hasDeleteProtection": rec.HasDeleteProtection})
	if isUniqueViolation(err) {
		return ErrDuplicateName
	}
	if err != nil {
		return dbErr("Update", err)
	}
	_, err = s.conn.Writer().Exec(ctx, `
		UPDATE external_certificate_authorities SET "appConnectionId" = @appConnectionId,
			"dnsAppConnectionId" = @dnsAppConnectionId, configuration = @configuration::json
		WHERE "caId" = @id AND type = @type`,
		pgx.NamedArgs{"id": rec.ID, "type": string(rec.Type), "appConnectionId": rec.AppConnectionID,
			"dnsAppConnectionId": rec.DNSAppConnectionID, "configuration": cfg})
	if err != nil {
		return dbErr("Update", err)
	}
	return nil
}

func (s *postgres) DeleteUnprotected(ctx context.Context, id uuid.UUID) (bool, error) {
	tag, err := s.conn.Writer().Exec(ctx,
		`DELETE FROM certificate_authorities WHERE id = @id AND "hasDeleteProtection" = false`, pgx.NamedArgs{"id": id})
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "23503" {
		return false, &ReferencedError{ByProfile: pgErr.ConstraintName == "pki_certificate_profiles_caid_foreign"}
	}
	if err != nil {
		return false, dbErr("DeleteUnprotected", err)
	}
	return tag.RowsAffected() > 0, nil
}

func (s *postgres) LockProjectDeletes(ctx context.Context, projectID string) error {
	if err := s.conn.LockID(ctx, hashing.PgAdvisoryLockHashText("delete-certificate-authority:"+projectID)); err != nil {
		return dbErr("LockProjectDeletes", err)
	}
	return nil
}

func (s *postgres) ProfileNamesUsing(ctx context.Context, caID uuid.UUID) ([]string, error) {
	// Guards the delete, so it reads the primary.
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx,
		`SELECT COALESCE(NULLIF(slug, ''), id::text) FROM pki_certificate_profiles WHERE "caId" = @caId ORDER BY "createdAt" ASC`,
		pgx.NamedArgs{"caId": caID})
	if err != nil {
		return nil, dbErr("ProfileNamesUsing", err)
	}
	names, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, dbErr("ProfileNamesUsing", err)
	}
	return names, nil
}

func (s *postgres) CountCAs(ctx context.Context, orgID *uuid.UUID) (int, error) {
	query := `SELECT count(*) FROM certificate_authorities ca JOIN projects p ON p.id = ca."projectId" WHERE p."deleteAfter" IS NULL`
	args := pgx.NamedArgs{}
	if orgID != nil {
		query += ` AND p."orgId" IN ` + sqlfilter.OrgTreeIDs("@orgId")
		args["orgId"] = *orgID
	}
	var count int
	if err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, query, args).Scan(&count); err != nil {
		return 0, dbErr("CountCAs", err)
	}
	return count, nil
}

const resourceTypeCA = "certificate-authority"

// TODO(port): pki-applications. Resource grants belong to the PKI resource access service; these
// write its memberships rows directly until it is ported.
func (s *postgres) GrantAdmin(ctx context.Context, g Grant) error {
	actorColumn, actorID := `"actorUserId"`, g.UserID
	if g.IdentityID != nil {
		actorColumn, actorID = `"actorIdentityId"`, g.IdentityID
	}
	if actorID == nil {
		return nil
	}
	_, err := s.conn.Writer().Exec(ctx, `
		WITH existing AS (
			SELECT id FROM memberships WHERE scope = 'resource' AND "scopeProjectId" = @projectId
				AND "scopeResourceType" = @resourceType AND "scopeResourceId" = @resourceId AND `+actorColumn+` = @actorId
		), created AS (
			INSERT INTO memberships (scope, `+actorColumn+`, "scopeOrgId", "scopeProjectId", "scopeResourceType", "scopeResourceId", "isActive")
			SELECT 'resource', @actorId, @orgId, @projectId, @resourceType, @resourceId, true
			WHERE NOT EXISTS (SELECT 1 FROM existing)
			RETURNING id
		)
		INSERT INTO membership_roles (role, "isTemporary", "membershipId") SELECT 'admin', false, id FROM created`,
		pgx.NamedArgs{"projectId": g.ProjectID, "orgId": g.OrgID, "resourceType": resourceTypeCA,
			"resourceId": strings.ToLower(g.CAID.String()), "actorId": *actorID})
	if err != nil {
		return dbErr("GrantAdmin", err)
	}
	return nil
}

func (s *postgres) DeleteGrants(ctx context.Context, orgID uuid.UUID, projectID string, caID uuid.UUID) error {
	_, err := s.conn.Writer().Exec(ctx, `
		DELETE FROM memberships WHERE scope = 'resource' AND "scopeOrgId" = @orgId AND "scopeProjectId" = @projectId
			AND "scopeResourceType" = @resourceType AND "scopeResourceId" = @resourceId`,
		pgx.NamedArgs{"orgId": orgID, "projectId": projectID, "resourceType": resourceTypeCA,
			"resourceId": strings.ToLower(caID.String())})
	if err != nil {
		return dbErr("DeleteGrants", err)
	}
	return nil
}

// TODO(port): alerting. CA alerts are removed in the CA's delete transaction, as in TS; move these queries
// behind the alerting service once it can join a transaction for this.
func (s *postgres) ListCAAlertsForUpdate(ctx context.Context, projectID string) ([]models.CAAlert, error) {
	rows, err := s.conn.Writer().Query(ctx, `
		SELECT id, condition FROM alerts WHERE "resourceType" = @resourceType AND "projectId" = @projectId
		ORDER BY id ASC FOR UPDATE`,
		pgx.NamedArgs{"resourceType": models.CAAlertResourceType, "projectId": projectID})
	if err != nil {
		return nil, dbErr("ListCAAlertsForUpdate", err)
	}
	alerts, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (models.CAAlert, error) {
		var id uuid.UUID
		var condition []byte
		if err := row.Scan(&id, &condition); err != nil {
			return models.CAAlert{}, err
		}
		return models.RestoreCAAlert(id, condition), nil
	})
	if err != nil {
		return nil, dbErr("ListCAAlertsForUpdate", err)
	}
	return alerts, nil
}

func (s *postgres) LiveCAIDs(ctx context.Context, projectID string, ids []uuid.UUID) ([]uuid.UUID, error) {
	rows, err := s.conn.Writer().Query(ctx,
		`SELECT id FROM certificate_authorities WHERE "projectId" = @projectId AND id = ANY(@ids)`,
		pgx.NamedArgs{"projectId": projectID, "ids": ids})
	if err != nil {
		return nil, dbErr("LiveCAIDs", err)
	}
	live, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if err != nil {
		return nil, dbErr("LiveCAIDs", err)
	}
	return live, nil
}

// DeleteAlerts locks the alerts in id order before their channels, the order an alert edit takes, so a delete
// and an edit never deadlock.
func (s *postgres) DeleteAlerts(ctx context.Context, ids []uuid.UUID) error {
	if len(ids) == 0 {
		return nil
	}
	w := s.conn.Writer()
	args := pgx.NamedArgs{"ids": ids}
	if _, err := w.Exec(ctx, `SELECT id FROM alerts WHERE id = ANY(@ids) ORDER BY id ASC FOR UPDATE`, args); err != nil {
		return dbErr("DeleteAlerts", err)
	}
	rows, err := w.Query(ctx, `SELECT DISTINCT "channelId" FROM alert_channel_memberships WHERE "alertId" = ANY(@ids)`, args)
	if err != nil {
		return dbErr("DeleteAlerts", err)
	}
	channels, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if err != nil {
		return dbErr("DeleteAlerts", err)
	}
	if _, err := w.Exec(ctx, `DELETE FROM alerts WHERE id = ANY(@ids)`, args); err != nil {
		return dbErr("DeleteAlerts", err)
	}
	if len(channels) == 0 {
		return nil
	}
	channelArgs := pgx.NamedArgs{"ids": channels}
	if _, err := w.Exec(ctx, `SELECT id FROM alert_channels WHERE id = ANY(@ids) ORDER BY id ASC FOR UPDATE`, channelArgs); err != nil {
		return dbErr("DeleteAlerts", err)
	}
	if _, err := w.Exec(ctx, `DELETE FROM alert_channels WHERE id = ANY(@ids)`, channelArgs); err != nil {
		return dbErr("DeleteAlerts", err)
	}
	return nil
}
