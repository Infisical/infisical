package store

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/secretsmanager/auditreport/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct {
	conn pgtx.Conn
}

// NewPostgres returns the Store backed by the audit_reports table.
func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const columns = `id::text AS id, "projectId", "orgId"::text AS "orgId", "requestedByUserId"::text AS "requestedByUserId",
	status, "reportConfigs", "emailRecipients", "resultSummary", "errorMessage", "createdAt", "updatedAt"`

type row struct {
	ID                string    `db:"id"`
	ProjectID         *string   `db:"projectId"`
	OrgID             *string   `db:"orgId"`
	RequestedByUserID *string   `db:"requestedByUserId"`
	Status            string    `db:"status"`
	ReportConfigs     []byte    `db:"reportConfigs"`
	EmailRecipients   []string  `db:"emailRecipients"`
	ResultSummary     []byte    `db:"resultSummary"`
	ErrorMessage      *string   `db:"errorMessage"`
	CreatedAt         time.Time `db:"createdAt"`
	UpdatedAt         time.Time `db:"updatedAt"`
}

type configJSON struct {
	Type   string         `json:"type"`
	Inputs map[string]any `json:"inputs"`
}

type resultJSON struct {
	Type      string  `json:"type"`
	RowCount  float64 `json:"rowCount"`
	Truncated bool    `json:"truncated"`
}

func (r row) model() (*models.Report, error) {
	var configs []configJSON
	if err := json.Unmarshal(r.ReportConfigs, &configs); err != nil {
		return nil, fmt.Errorf("decode reportConfigs: %w", err)
	}
	out := &models.Report{
		ID: r.ID, ProjectID: r.ProjectID, OrgID: r.OrgID, RequestedByUserID: r.RequestedByUserID,
		Status: models.Status(r.Status), EmailRecipients: r.EmailRecipients, ErrorMessage: r.ErrorMessage,
		CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt, Configs: make([]models.Config, 0, len(configs)),
	}
	if out.EmailRecipients == nil {
		out.EmailRecipients = []string{}
	}
	for _, c := range configs {
		out.Configs = append(out.Configs, models.Config{Type: models.Type(c.Type), Inputs: c.Inputs})
	}
	if len(r.ResultSummary) > 0 && string(r.ResultSummary) != "null" {
		var results []resultJSON
		if err := json.Unmarshal(r.ResultSummary, &results); err != nil {
			return nil, fmt.Errorf("decode resultSummary: %w", err)
		}
		out.ResultSummary = make([]models.ResultEntry, 0, len(results))
		for _, e := range results {
			out.ResultSummary = append(out.ResultSummary, models.ResultEntry{Type: models.Type(e.Type), RowCount: e.RowCount, Truncated: e.Truncated})
		}
	}
	return out, nil
}

func collect(rows pgx.Rows, err error) ([]models.Report, error) {
	if err != nil {
		return nil, err
	}
	list, err := pgx.CollectRows(rows, pgx.RowToStructByName[row])
	if err != nil {
		return nil, err
	}
	out := make([]models.Report, 0, len(list))
	for _, r := range list {
		m, err := r.model()
		if err != nil {
			return nil, err
		}
		out = append(out, *m)
	}
	return out, nil
}

func (p *postgres) FindByID(ctx context.Context, id string) (*models.Report, error) {
	list, err := collect(p.conn.Reader(pgtx.Replica).Query(ctx,
		`SELECT `+columns+` FROM audit_reports WHERE id::text = @id`, pgx.NamedArgs{"id": id}))
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find audit report").WithErrf("auditreport.FindByID(id=%s): %w", id, err)
	}
	if len(list) == 0 {
		return nil, nil
	}
	return &list[0], nil
}

func (p *postgres) list(ctx context.Context, column, value string, page Page) ([]models.Report, error) {
	list, err := collect(p.conn.Reader(pgtx.Replica).Query(ctx,
		`SELECT `+columns+` FROM audit_reports WHERE "`+column+`"::text = @value ORDER BY "createdAt" DESC OFFSET @offset LIMIT @limit`,
		pgx.NamedArgs{"value": value, "offset": page.Offset, "limit": page.Limit}))
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list audit reports").WithErrf("auditreport.list(%s=%s): %w", column, value, err)
	}
	return list, nil
}

func (p *postgres) count(ctx context.Context, conn pg.Querier, column, value string, inFlightOnly bool) (int, error) {
	var n int
	err := conn.QueryRow(ctx,
		`SELECT COUNT(*) FROM audit_reports WHERE "`+column+`"::text = @value AND (NOT @inFlightOnly OR status = ANY(@statuses))`,
		pgx.NamedArgs{"value": value, "inFlightOnly": inFlightOnly,
			"statuses": []string{string(models.StatusPending), string(models.StatusProcessing)}}).Scan(&n)
	if err != nil {
		return 0, errutil.DatabaseErr("Failed to count audit reports").WithErrf("auditreport.count(%s=%s): %w", column, value, err)
	}
	return n, nil
}

func (p *postgres) ListByProject(ctx context.Context, projectID string, page Page) ([]models.Report, error) {
	return p.list(ctx, "projectId", projectID, page)
}

func (p *postgres) CountByProject(ctx context.Context, projectID string) (int, error) {
	return p.count(ctx, p.conn.Reader(pgtx.Replica), "projectId", projectID, false)
}

func (p *postgres) ListByOrg(ctx context.Context, orgID string, page Page) ([]models.Report, error) {
	return p.list(ctx, "orgId", orgID, page)
}

func (p *postgres) CountByOrg(ctx context.Context, orgID string) (int, error) {
	return p.count(ctx, p.conn.Reader(pgtx.Replica), "orgId", orgID, false)
}

func (p *postgres) CountInFlightByProject(ctx context.Context, projectID string) (int, error) {
	return p.count(ctx, p.conn.Writer(), "projectId", projectID, true)
}

func (p *postgres) CountInFlightByOrg(ctx context.Context, orgID string) (int, error) {
	return p.count(ctx, p.conn.Writer(), "orgId", orgID, true)
}

func (p *postgres) lock(ctx context.Context, key int64) error {
	if _, err := p.conn.Writer().Exec(ctx, `SELECT pg_advisory_xact_lock($1)`, key); err != nil {
		return errutil.DatabaseErr("Failed to lock audit report requests").WithErrf("auditreport.lock: %w", err)
	}
	return nil
}

func (p *postgres) LockProjectRequests(ctx context.Context, projectID string) error {
	return p.lock(ctx, keystore.PgLockAuditReportRequest(projectID))
}

func (p *postgres) LockOrgRequests(ctx context.Context, orgID string) error {
	return p.lock(ctx, keystore.PgLockOrgAuditReportRequest(orgID))
}

func (p *postgres) Create(ctx context.Context, r *models.Report) (*models.Report, error) {
	configs := make([]configJSON, 0, len(r.Configs))
	for _, c := range r.Configs {
		configs = append(configs, configJSON{Type: string(c.Type), Inputs: c.Inputs})
	}
	rawConfigs, err := json.Marshal(configs)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to create audit report").WithErrf("auditreport.Create: %w", err)
	}
	list, err := collect(p.conn.Writer().Query(ctx, `
		INSERT INTO audit_reports ("projectId", "orgId", "requestedByUserId", status, "reportConfigs", "emailRecipients")
		VALUES (@projectId, @orgId::uuid, @requestedBy::uuid, @status, @configs, @recipients)
		RETURNING `+columns,
		pgx.NamedArgs{"projectId": r.ProjectID, "orgId": r.OrgID, "requestedBy": r.RequestedByUserID,
			"status": string(r.Status), "configs": rawConfigs, "recipients": r.EmailRecipients}))
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to create audit report").WithErrf("auditreport.Create: %w", err)
	}
	return &list[0], nil
}

func (p *postgres) Delete(ctx context.Context, id string) error {
	if _, err := p.conn.Writer().Exec(ctx, `DELETE FROM audit_reports WHERE id::text = @id`, pgx.NamedArgs{"id": id}); err != nil {
		return errutil.DatabaseErr("Failed to delete audit report").WithErrf("auditreport.Delete(id=%s): %w", id, err)
	}
	return nil
}

func (p *postgres) MarkProcessing(ctx context.Context, id string) error {
	if _, err := p.conn.Writer().Exec(ctx, `UPDATE audit_reports SET status = @status, "updatedAt" = NOW() WHERE id::text = @id`,
		pgx.NamedArgs{"id": id, "status": string(models.StatusProcessing)}); err != nil {
		return errutil.DatabaseErr("Failed to update audit report").WithErrf("auditreport.MarkProcessing(id=%s): %w", id, err)
	}
	return nil
}

func (p *postgres) MarkDelivered(ctx context.Context, id string, status models.Status, results []models.ResultEntry) error {
	summary := make([]resultJSON, 0, len(results))
	for _, r := range results {
		summary = append(summary, resultJSON{Type: string(r.Type), RowCount: r.RowCount, Truncated: r.Truncated})
	}
	raw, err := json.Marshal(summary)
	if err != nil {
		return errutil.DatabaseErr("Failed to update audit report").WithErrf("auditreport.MarkDelivered(id=%s): %w", id, err)
	}
	if _, err := p.conn.Writer().Exec(ctx, `UPDATE audit_reports
		SET status = @status, "resultSummary" = @summary, "errorMessage" = NULL, "updatedAt" = NOW() WHERE id::text = @id`,
		pgx.NamedArgs{"id": id, "status": string(status), "summary": raw}); err != nil {
		return errutil.DatabaseErr("Failed to update audit report").WithErrf("auditreport.MarkDelivered(id=%s): %w", id, err)
	}
	return nil
}

func (p *postgres) MarkFailed(ctx context.Context, id, message string) error {
	if _, err := p.conn.Writer().Exec(ctx, `UPDATE audit_reports SET status = @status, "errorMessage" = @message, "updatedAt" = NOW()
		WHERE id::text = @id`, pgx.NamedArgs{"id": id, "status": string(models.StatusFailed), "message": message}); err != nil {
		return errutil.DatabaseErr("Failed to update audit report").WithErrf("auditreport.MarkFailed(id=%s): %w", id, err)
	}
	return nil
}
