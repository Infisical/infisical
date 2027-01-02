package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/certificates/pkisync/models"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// sqlBuilder collects WHERE conditions and their named arguments.
type sqlBuilder struct {
	conds []string
	args  pgx.NamedArgs
}

func newSQLBuilder() *sqlBuilder { return &sqlBuilder{args: pgx.NamedArgs{}} }

func (b *sqlBuilder) arg(v any) string {
	name := fmt.Sprintf("a%d", len(b.args))
	b.args[name] = v
	return "@" + name
}

func (b *sqlBuilder) where(cond string) { b.conds = append(b.conds, cond) }

func (b *sqlBuilder) sql() string {
	if len(b.conds) == 0 {
		return ""
	}
	return " WHERE " + strings.Join(b.conds, " AND ")
}

// permissionCondition is the SQL form of one permission filter on a certificates column, as the TS
// applyProcessedPermissionRulesToQuery builds it. ok is false for a filter with no value, which TS skips.
func (b *sqlBuilder) permissionCondition(field string, f casl.FieldFilter) (cond string, ok bool) {
	if f.Value == nil {
		return "", false
	}
	column := pgx.Identifier{"certificates", field}.Sanitize()
	pattern := func() string {
		text := fmt.Sprint(f.Value)
		if f.IsPattern {
			text = strings.ReplaceAll(text, "*", "%")
		}
		return text
	}
	list := func() any {
		if values, isList := f.Value.([]any); isList {
			out := make([]string, 0, len(values))
			for _, v := range values {
				out = append(out, fmt.Sprint(v))
			}
			return out
		}
		return []string{fmt.Sprint(f.Value)}
	}
	switch f.Operator {
	case "!=", ">", ">=", "<", "<=":
		return column + " " + f.Operator + " " + b.arg(fmt.Sprint(f.Value)), true
	case "LIKE":
		return column + " LIKE " + b.arg(pattern()), true
	case "NOT LIKE":
		return column + " NOT LIKE " + b.arg(pattern()), true
	case "IN":
		return column + " = ANY(" + b.arg(list()) + ")", true
	case "NOT IN":
		return "NOT (" + column + " = ANY(" + b.arg(list()) + "))", true
	case "IS NULL":
		return column + " IS NULL", true
	case "IS NOT NULL":
		return column + " IS NOT NULL", true
	default:
		return column + " = " + b.arg(fmt.Sprint(f.Value)), true
	}
}

func (b *sqlBuilder) ruleConditions(rule casl.FieldFilters) []string {
	var conds []string
	for field, filters := range rule {
		for _, f := range filters {
			if cond, ok := b.permissionCondition(field, f); ok {
				conds = append(conds, cond)
			}
		}
	}
	return conds
}

// permission limits the query to certificates the read filter allows: any one allow rule, and none of
// the forbid conditions.
func (b *sqlBuilder) permission(read ReadFilter) {
	if read == nil {
		return
	}
	if len(read.Allow) > 0 {
		var alternatives []string
		for _, rule := range read.Allow {
			conds := b.ruleConditions(rule)
			if len(conds) == 0 {
				alternatives = append(alternatives, "TRUE")
				continue
			}
			alternatives = append(alternatives, "("+strings.Join(conds, " AND ")+")")
		}
		b.where("(" + strings.Join(alternatives, " OR ") + ")")
	}
	for _, rule := range read.Forbid {
		for _, cond := range b.ruleConditions(rule) {
			b.where(cond)
		}
	}
}

func (b *sqlBuilder) syncFilterMatch(filters *models.Filters, scope MatchScope, read ReadFilter) {
	b.where(`certificates."projectId" = ` + b.arg(scope.ProjectID))
	b.where(`certificates."applicationId" = ` + b.arg(scope.ApplicationID))
	b.where(`certificates.status = 'active'`)
	b.where(`certificates."notAfter" > ` + b.arg(time.Now()))
	b.where(`certificates."renewedByCertificateId" IS NULL`)
	b.where(`certificates."deletedAt" IS NULL`)
	if filters != nil {
		if filters.CertificateOrderIDs != nil {
			b.where(`certificates."orderId" = ANY(` + b.arg(filters.CertificateOrderIDs) + `)`)
		}
		if filters.ProfileIDs != nil {
			b.where(`certificates."profileId" = ANY(` + b.arg(filters.ProfileIDs) + `)`)
		}
		if filters.Metadata != nil {
			if len(filters.Metadata) == 0 {
				b.where("1 = 0")
			}
			for _, m := range filters.Metadata {
				cond := `EXISTS (SELECT 1 FROM resource_metadata rm WHERE rm."certificateId" = certificates.id AND rm.key = ` + b.arg(m.Key)
				if m.Value != nil {
					cond += ` AND rm.value = ` + b.arg(*m.Value)
				}
				b.where(cond + ")")
			}
		}
	}
	b.permission(read)
}

type matchedRow struct {
	ID           uuid.UUID `db:"id"`
	CommonName   string    `db:"commonName"`
	SerialNumber string    `db:"serialNumber"`
	NotAfter     time.Time `db:"notAfter"`
	OrderID      uuid.UUID `db:"orderId"`
	ProfileName  *string   `db:"profileName"`
}

func (s *postgres) MatchCertificates(ctx context.Context, filters *models.Filters, scope MatchScope, read ReadFilter, offset, limit int) ([]models.MatchedCertificate, error) {
	b := newSQLBuilder()
	b.syncFilterMatch(filters, scope, read)
	query := `SELECT certificates.id, certificates."commonName", certificates."serialNumber", certificates."notAfter",
		certificates."orderId", p.slug AS "profileName"
		FROM certificates LEFT JOIN pki_certificate_profiles p ON p.id = certificates."profileId"` + b.sql() +
		` ORDER BY certificates."commonName" ASC`
	if offset > 0 {
		query += " OFFSET " + b.arg(offset)
	}
	if limit > 0 {
		query += " LIMIT " + b.arg(limit)
	}
	// Reconciliation decides links from this read, so it must see certificates just issued.
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx, query, b.args)
	if err != nil {
		return nil, dbErr("MatchCertificates", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[matchedRow])
	if err != nil {
		return nil, dbErr("MatchCertificates", err)
	}
	out := make([]models.MatchedCertificate, 0, len(found))
	for _, r := range found {
		out = append(out, models.MatchedCertificate(r))
	}
	return out, nil
}

func (s *postgres) CountMatchingCertificates(ctx context.Context, filters *models.Filters, scope MatchScope, read ReadFilter) (int, error) {
	b := newSQLBuilder()
	b.syncFilterMatch(filters, scope, read)
	var count int
	if err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT COUNT(certificates.id) FROM certificates`+b.sql(), b.args).Scan(&count); err != nil {
		return 0, dbErr("CountMatchingCertificates", err)
	}
	return count, nil
}

func (s *postgres) ReadableCertificateIDs(ctx context.Context, projectID string, ids []uuid.UUID, read ReadFilter) ([]uuid.UUID, error) {
	if len(ids) == 0 {
		return []uuid.UUID{}, nil
	}
	b := newSQLBuilder()
	b.where(`certificates."projectId" = ` + b.arg(projectID))
	b.where(`certificates.id = ANY(` + b.arg(ids) + `)`)
	b.permission(read)
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx, `SELECT certificates.id FROM certificates`+b.sql(), b.args)
	if err != nil {
		return nil, dbErr("ReadableCertificateIDs", err)
	}
	out, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if err != nil {
		return nil, dbErr("ReadableCertificateIDs", err)
	}
	return out, nil
}

type orderRow struct {
	OrderID    uuid.UUID `db:"orderId"`
	CommonName string    `db:"commonName"`
	AltNames   *string   `db:"altNames"`
}

func (s *postgres) LatestCertificatesByOrderIDs(ctx context.Context, scope MatchScope, orderIDs []uuid.UUID, read ReadFilter) ([]models.CertificateOrder, error) {
	if len(orderIDs) == 0 {
		return []models.CertificateOrder{}, nil
	}
	b := newSQLBuilder()
	b.where(`certificates."projectId" = ` + b.arg(scope.ProjectID))
	b.where(`certificates."applicationId" = ` + b.arg(scope.ApplicationID))
	b.where(`certificates."orderId" = ANY(` + b.arg(orderIDs) + `)`)
	b.permission(read)
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT DISTINCT ON (certificates."orderId") certificates."orderId",
		certificates."commonName", certificates."altNames" FROM certificates`+b.sql()+`
		ORDER BY certificates."orderId" ASC, certificates."deletedAt" IS NOT NULL, certificates."notBefore" DESC, certificates."createdAt" DESC`, b.args)
	if err != nil {
		return nil, dbErr("LatestCertificatesByOrderIDs", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[orderRow])
	if err != nil {
		return nil, dbErr("LatestCertificatesByOrderIDs", err)
	}
	out := make([]models.CertificateOrder, 0, len(found))
	for _, r := range found {
		out = append(out, models.CertificateOrder(r))
	}
	return out, nil
}

type certificateRecordRow struct {
	ID                     uuid.UUID  `db:"id"`
	ProjectID              string     `db:"projectId"`
	ApplicationID          *uuid.UUID `db:"applicationId"`
	OrderID                uuid.UUID  `db:"orderId"`
	CommonName             string     `db:"commonName"`
	AltNames               *string    `db:"altNames"`
	FriendlyName           *string    `db:"friendlyName"`
	SerialNumber           string     `db:"serialNumber"`
	Status                 string     `db:"status"`
	NotAfter               time.Time  `db:"notAfter"`
	RenewedByCertificateID *uuid.UUID `db:"renewedByCertificateId"`
	DeletedAt              *time.Time `db:"deletedAt"`
}

func (s *postgres) FindCertificates(ctx context.Context, projectID string, ids []uuid.UUID) ([]models.Certificate, error) {
	if len(ids) == 0 {
		return []models.Certificate{}, nil
	}
	// Guards link writes, so it reads the primary.
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx, `SELECT id, "projectId", "applicationId", "orderId", "commonName",
		"altNames", "friendlyName", "serialNumber", status, "notAfter", "renewedByCertificateId", "deletedAt"
		FROM certificates WHERE "projectId" = @projectId AND id = ANY(@ids)`, pgx.NamedArgs{"projectId": projectID, "ids": ids})
	if err != nil {
		return nil, dbErr("FindCertificates", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[certificateRecordRow])
	if err != nil {
		return nil, dbErr("FindCertificates", err)
	}
	out := make([]models.Certificate, 0, len(found))
	for _, r := range found {
		out = append(out, models.Certificate{
			ID: r.ID, ProjectID: r.ProjectID, ApplicationID: r.ApplicationID, OrderID: r.OrderID, CommonName: r.CommonName,
			AltNames: r.AltNames, FriendlyName: r.FriendlyName, SerialNumber: r.SerialNumber,
			Status: models.CertificateStatus(r.Status), NotAfter: r.NotAfter,
			RenewedByCertificateID: r.RenewedByCertificateID, DeletedAt: r.DeletedAt,
		})
	}
	return out, nil
}

type linkRow struct {
	ID                 uuid.UUID       `db:"id"`
	SyncID             uuid.UUID       `db:"pkiSyncId"`
	CertificateID      *uuid.UUID      `db:"certificateId"`
	SyncStatus         *string         `db:"syncStatus"`
	LastSyncMessage    *string         `db:"lastSyncMessage"`
	LastSyncedAt       *time.Time      `db:"lastSyncedAt"`
	CreatedAt          time.Time       `db:"createdAt"`
	UpdatedAt          time.Time       `db:"updatedAt"`
	ExternalIdentifier *string         `db:"externalIdentifier"`
	SyncMetadata       json.RawMessage `db:"syncMetadata"`
}

func (s *postgres) ListLinks(ctx context.Context, syncID uuid.UUID) ([]models.CertificateLink, error) {
	// Decides which unlinked certificates are still at the destination, so it reads the primary.
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx, `SELECT id, "pkiSyncId", "certificateId", "syncStatus", "lastSyncMessage",
		"lastSyncedAt", "createdAt", "updatedAt", "externalIdentifier", "syncMetadata"
		FROM certificate_syncs WHERE "pkiSyncId" = @syncId ORDER BY "createdAt" DESC`, pgx.NamedArgs{"syncId": syncID})
	if err != nil {
		return nil, dbErr("ListLinks", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[linkRow])
	if err != nil {
		return nil, dbErr("ListLinks", err)
	}
	out := make([]models.CertificateLink, 0, len(found))
	for _, r := range found {
		var metadata struct {
			Files []string `json:"files"`
		}
		if len(r.SyncMetadata) > 0 {
			_ = json.Unmarshal(r.SyncMetadata, &metadata)
		}
		out = append(out, models.CertificateLink{
			ID: r.ID, SyncID: r.SyncID, CertificateID: r.CertificateID, SyncStatus: r.SyncStatus, LastSyncMessage: r.LastSyncMessage,
			LastSyncedAt: r.LastSyncedAt, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt, ExternalIdentifier: r.ExternalIdentifier,
			DeliveredFiles: metadata.Files,
		})
	}
	return out, nil
}

func (s *postgres) AddLinks(ctx context.Context, syncID uuid.UUID, certificateIDs []uuid.UUID) error {
	if len(certificateIDs) == 0 {
		return nil
	}
	_, err := s.conn.Writer().Exec(ctx, `INSERT INTO certificate_syncs ("pkiSyncId", "certificateId", "syncStatus")
		SELECT @syncId, id, 'pending' FROM unnest(@ids::uuid[]) AS id`, pgx.NamedArgs{"syncId": syncID, "ids": certificateIDs})
	if err != nil {
		return dbErr("AddLinks", err)
	}
	return nil
}

func (s *postgres) RemoveLinks(ctx context.Context, syncID uuid.UUID, certificateIDs []uuid.UUID) error {
	if len(certificateIDs) == 0 {
		return nil
	}
	_, err := s.conn.Writer().Exec(ctx, `DELETE FROM certificate_syncs WHERE "pkiSyncId" = @syncId AND "certificateId" = ANY(@ids)`,
		pgx.NamedArgs{"syncId": syncID, "ids": certificateIDs})
	if err != nil {
		return dbErr("RemoveLinks", err)
	}
	return nil
}

// EncodeFilters is the stored JSON of a sync's filters, with unset kinds left out.
func EncodeFilters(f *models.Filters) ([]byte, error) {
	if f == nil {
		return nil, nil
	}
	stored := map[string]any{}
	if f.ProfileIDs != nil {
		stored["profileIds"] = f.ProfileIDs
	}
	if f.CertificateOrderIDs != nil {
		stored["certificateOrderIds"] = f.CertificateOrderIDs
	}
	if f.Metadata != nil {
		list := make([]map[string]any, 0, len(f.Metadata))
		for _, m := range f.Metadata {
			entry := map[string]any{"key": m.Key}
			if m.Value != nil {
				entry["value"] = *m.Value
			}
			list = append(list, entry)
		}
		stored["metadata"] = list
	}
	return json.Marshal(stored)
}

func (s *postgres) UpdateFilters(ctx context.Context, syncID uuid.UUID, filters *models.Filters) error {
	encoded, err := EncodeFilters(filters)
	if err != nil {
		return dbErr("UpdateFilters", err)
	}
	var value any
	if encoded != nil {
		value = string(encoded)
	}
	if _, err := s.conn.Writer().Exec(ctx, `UPDATE pki_syncs SET filters = @filters, "updatedAt" = NOW() WHERE id = @id`,
		pgx.NamedArgs{"id": syncID, "filters": value}); err != nil {
		return dbErr("UpdateFilters", err)
	}
	return nil
}

func (s *postgres) FindApplication(ctx context.Context, id uuid.UUID) (*models.Application, error) {
	var app models.Application
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT id, "projectId", name FROM pki_applications WHERE id = @id`,
		pgx.NamedArgs{"id": id}).Scan(&app.ID, &app.ProjectID, &app.Name)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent application
	}
	if err != nil {
		return nil, dbErr("FindApplication", err)
	}
	return &app, nil
}

func (s *postgres) ApplicationProfileIDs(ctx context.Context, applicationID uuid.UUID) ([]uuid.UUID, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT "profileId" FROM pki_application_profiles WHERE "applicationId" = @id`,
		pgx.NamedArgs{"id": applicationID})
	if err != nil {
		return nil, dbErr("ApplicationProfileIDs", err)
	}
	out, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if err != nil {
		return nil, dbErr("ApplicationProfileIDs", err)
	}
	return out, nil
}
