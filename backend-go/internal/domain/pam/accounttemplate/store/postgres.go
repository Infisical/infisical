package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/infisical/api/internal/domain/pam/accounttemplate/models"
	"github.com/infisical/api/internal/domain/pam/accounttype"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const uniqueViolation = "23505"

// Schedules are spread by up to 10% of the interval, capped, so accounts created together do not all run at once.
const (
	rotationJitterCapSeconds  = 3600
	heartbeatJitterCapSeconds = 1800
	jitterFactor              = 0.1
)

// accountWillRotateSQL and accountNeedsRotationAccountSQL mirror the TS rotation readiness predicates.
const (
	accountWillRotateSQL           = `"rotationAccountId" IS NOT NULL AND ("rotationAccountId" <> "id" OR "credentialConfigured")`
	accountNeedsRotationAccountSQL = `"rotationAccountId" IS NULL OR ("rotationAccountId" = "id" AND NOT "credentialConfigured")`
)

type postgres struct{ conn pgtx.Conn }

// NewPostgres returns the Store backed by pam_account_templates.
func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const columns = `t.id, t."projectId", t.name, t.description, t.type, t.policies, t.settings, t."gatewayId",
	t."gatewayPoolId", t."recordingConnectionId", t."createdAt", t."updatedAt"`

type row struct {
	ID                    uuid.UUID  `db:"id"`
	ProjectID             string     `db:"projectId"`
	Name                  string     `db:"name"`
	Description           *string    `db:"description"`
	Type                  string     `db:"type"`
	Policies              []byte     `db:"policies"`
	Settings              []byte     `db:"settings"`
	GatewayID             *uuid.UUID `db:"gatewayId"`
	GatewayPoolID         *uuid.UUID `db:"gatewayPoolId"`
	RecordingConnectionID *uuid.UUID `db:"recordingConnectionId"`
	CreatedAt             time.Time  `db:"createdAt"`
	UpdatedAt             time.Time  `db:"updatedAt"`
}

func (r *row) model() *models.Template {
	return models.Restore(&models.Record{
		ID: r.ID, ProjectID: r.ProjectID, Name: r.Name, Description: r.Description, Type: accounttype.Type(r.Type),
		Policies: json.RawMessage(r.Policies), Settings: json.RawMessage(r.Settings), GatewayID: r.GatewayID,
		GatewayPoolID: r.GatewayPoolID, RecordingConnectionID: r.RecordingConnectionID,
		CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
	})
}

func one(rows pgx.Rows, queryErr error, op string) (*models.Template, error) {
	err := queryErr
	var r row
	if err == nil {
		r, err = pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[row])
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == uniqueViolation {
		return nil, ErrNameTaken
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to query PAM account templates").WithErrf("%s: %w", op, err)
	}
	return r.model(), nil
}

// jsonArg binds a raw JSON document, keeping an absent one as SQL NULL.
func jsonArg(raw json.RawMessage) any {
	if len(raw) == 0 {
		return nil
	}
	return string(raw)
}

func args(t *models.Template) pgx.NamedArgs {
	rec := t.Record()
	return pgx.NamedArgs{
		"id": rec.ID, "projectId": rec.ProjectID, "name": rec.Name, "description": rec.Description,
		"type": string(rec.Type), "policies": jsonArg(rec.Policies), "settings": jsonArg(rec.Settings),
		"gatewayId": rec.GatewayID, "gatewayPoolId": rec.GatewayPoolID, "recordingConnectionId": rec.RecordingConnectionID,
	}
}

func (s *postgres) Create(ctx context.Context, t *models.Template) (*models.Template, error) {
	rows, err := s.conn.Writer().Query(ctx, `
		INSERT INTO pam_account_templates AS t (id, "projectId", name, description, type, policies, settings,
			"gatewayId", "gatewayPoolId", "recordingConnectionId")
		VALUES (@id, @projectId, @name, @description, @type, @policies::jsonb, @settings::jsonb,
			@gatewayId, @gatewayPoolId, @recordingConnectionId)
		RETURNING `+columns, args(t))
	return one(rows, err, "accounttemplate.Create")
}

func (s *postgres) FindByID(ctx context.Context, id uuid.UUID) (*models.Template, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx,
		`SELECT `+columns+` FROM pam_account_templates t WHERE t.id = @id`, pgx.NamedArgs{"id": id})
	return one(rows, err, "accounttemplate.FindByID")
}

func (s *postgres) ListByProject(ctx context.Context, projectID string, f Filter) ([]ListItem, error) {
	query := `SELECT ` + columns + `, COUNT(a.id)::int AS "accountCount"
		FROM pam_account_templates t
		LEFT JOIN pam_accounts a ON a."templateId" = t.id
		WHERE t."projectId" = @projectId`
	named := pgx.NamedArgs{"projectId": projectID}
	if f.Search != "" {
		query += ` AND (t.name ILIKE @search OR t.type ILIKE @search)`
		named["search"] = "%" + likeEscape(f.Search) + "%"
	}
	if f.Type != "" {
		query += ` AND t.type = @type`
		named["type"] = string(f.Type)
	}
	query += ` GROUP BY t.id ORDER BY t.name ASC`
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, query, named)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list PAM account templates").WithErrf("accounttemplate.ListByProject: %w", err)
	}
	type countedRow struct {
		row
		AccountCount int `db:"accountCount"`
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[countedRow])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list PAM account templates").WithErrf("accounttemplate.ListByProject: %w", err)
	}
	items := make([]ListItem, len(found))
	for i := range found {
		items[i] = ListItem{Template: found[i].model(), AccountCount: found[i].AccountCount}
	}
	return items, nil
}

func (s *postgres) Save(ctx context.Context, t *models.Template) (*models.Template, error) {
	rows, err := s.conn.Writer().Query(ctx, `
		UPDATE pam_account_templates AS t SET name = @name, description = @description, policies = @policies::jsonb,
			settings = @settings::jsonb, "gatewayId" = @gatewayId, "gatewayPoolId" = @gatewayPoolId,
			"recordingConnectionId" = @recordingConnectionId, "updatedAt" = now()
		WHERE t.id = @id
		RETURNING `+columns, args(t))
	return one(rows, err, "accounttemplate.Save")
}

func (s *postgres) Delete(ctx context.Context, id uuid.UUID) (*models.Template, error) {
	rows, err := s.conn.Writer().Query(ctx,
		`DELETE FROM pam_account_templates AS t WHERE t.id = @id RETURNING `+columns, pgx.NamedArgs{"id": id})
	return one(rows, err, "accounttemplate.Delete")
}

// Stats reads the primary: it guards the delete that follows and must see accounts just created.
func (s *postgres) Stats(ctx context.Context, id uuid.UUID) (models.Stats, error) {
	var st models.Stats
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `
		SELECT count(*)::int,
			(count(*) FILTER (WHERE `+accountWillRotateSQL+`))::int,
			(count(*) FILTER (WHERE `+accountNeedsRotationAccountSQL+`))::int
		FROM pam_accounts WHERE "templateId" = @id`, pgx.NamedArgs{"id": id}).
		Scan(&st.AccountCount, &st.WillRotate, &st.NeedsRotationAccount)
	if err != nil {
		return st, errutil.DatabaseErr("Failed to count PAM accounts").WithErrf("accounttemplate.Stats: %w", err)
	}
	return st, nil
}

// CountInOrgTree reads the primary: it backs a limit check that must see templates just created.
func (s *postgres) CountInOrgTree(ctx context.Context, rootOrgID uuid.UUID) (int, error) {
	var count int
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `
		SELECT count(*)::int FROM pam_account_templates WHERE "projectId" IN (
			SELECT p.id FROM projects p WHERE p.type = 'pam' AND p."deleteAfter" IS NULL
				AND p."orgId" IN (SELECT o.id FROM organizations o WHERE o.id = @rootOrgId OR o."rootOrgId" = @rootOrgId))`,
		pgx.NamedArgs{"rootOrgId": rootOrgID}).Scan(&count)
	if err != nil {
		return 0, errutil.DatabaseErr("Failed to count PAM account templates").WithErrf("accounttemplate.CountInOrgTree: %w", err)
	}
	return count, nil
}

func (s *postgres) RecordingOverrideApps(ctx context.Context, id uuid.UUID) ([]string, error) {
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx, `
		SELECT c.app FROM pam_accounts a JOIN app_connections c ON c.id = a."recordingConnectionId"
		WHERE a."templateId" = @id`, pgx.NamedArgs{"id": id})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to read recording connections").WithErrf("accounttemplate.RecordingOverrideApps: %w", err)
	}
	apps, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to read recording connections").WithErrf("accounttemplate.RecordingOverrideApps: %w", err)
	}
	return apps, nil
}

func (s *postgres) settingsOf(ctx context.Context, id uuid.UUID) (*models.Template, error) {
	rows, err := s.conn.Writer().Query(ctx, `SELECT `+columns+` FROM pam_account_templates t WHERE t.id = @id`, pgx.NamedArgs{"id": id})
	return one(rows, err, "accounttemplate.settingsOf")
}

func jitterCap(interval, capSeconds int) float64 {
	return min(float64(interval)*jitterFactor, float64(capSeconds))
}

const nextRunSQL = `GREATEST(COALESCE(%s, now()) + make_interval(secs => @interval), now()) + make_interval(secs => floor(random() * @jitter)::int)`

func (s *postgres) RescheduleRotations(ctx context.Context, id uuid.UUID, rescheduleReady bool) error {
	t, err := s.settingsOf(ctx, id)
	if err != nil || t == nil {
		return err
	}
	rotation := t.Settings().Rotation
	w := s.conn.Writer()
	fail := func(err error) error {
		return errutil.DatabaseErr("Failed to schedule rotations").WithErrf("accounttemplate.RescheduleRotations: %w", err)
	}
	if !t.Type().Rotatable() || !rotation.Scheduled() {
		if _, err := w.Exec(ctx, `UPDATE pam_accounts SET "nextRotationAt" = NULL WHERE "templateId" = @id AND "nextRotationAt" IS NOT NULL`,
			pgx.NamedArgs{"id": id}); err != nil {
			return fail(err)
		}
		return nil
	}
	if _, err := w.Exec(ctx, `UPDATE pam_accounts SET "nextRotationAt" = NULL
		WHERE "templateId" = @id AND "nextRotationAt" IS NOT NULL AND (`+accountNeedsRotationAccountSQL+`)`,
		pgx.NamedArgs{"id": id}); err != nil {
		return fail(err)
	}
	query := `UPDATE pam_accounts SET "nextRotationAt" = ` + sprintf(nextRunSQL, `"lastRotatedAt"`) +
		` WHERE "templateId" = @id AND (` + accountWillRotateSQL + `)`
	if !rescheduleReady {
		query += ` AND "nextRotationAt" IS NULL`
	}
	interval := *rotation.IntervalSeconds
	if _, err := w.Exec(ctx, query, pgx.NamedArgs{"id": id, "interval": interval, "jitter": jitterCap(interval, rotationJitterCapSeconds)}); err != nil {
		return fail(err)
	}
	return nil
}

// RescheduleHeartbeats leaves accounts stopped by a rejected credential stopped: a settings change does not clear that.
func (s *postgres) RescheduleHeartbeats(ctx context.Context, id uuid.UUID, rescheduleAll bool) error {
	t, err := s.settingsOf(ctx, id)
	if err != nil || t == nil {
		return err
	}
	heartbeat := t.Settings().Heartbeat
	w := s.conn.Writer()
	fail := func(err error) error {
		return errutil.DatabaseErr("Failed to schedule heartbeats").WithErrf("accounttemplate.RescheduleHeartbeats: %w", err)
	}
	if !heartbeat.Scheduled() {
		if _, err := w.Exec(ctx, `UPDATE pam_accounts SET "nextHeartbeatAt" = NULL WHERE "templateId" = @id AND "nextHeartbeatAt" IS NOT NULL`,
			pgx.NamedArgs{"id": id}); err != nil {
			return fail(err)
		}
		return nil
	}
	query := `UPDATE pam_accounts SET "nextHeartbeatAt" = ` + sprintf(nextRunSQL, `"lastHeartbeatAt"`) +
		` WHERE "templateId" = @id AND ("heartbeatStatus" IS NULL OR "heartbeatStatus" <> 'invalid-credentials')`
	if !rescheduleAll {
		query += ` AND "nextHeartbeatAt" IS NULL`
	}
	interval := *heartbeat.IntervalSeconds
	if _, err := w.Exec(ctx, query, pgx.NamedArgs{"id": id, "interval": interval, "jitter": jitterCap(interval, heartbeatJitterCapSeconds)}); err != nil {
		return fail(err)
	}
	return nil
}
