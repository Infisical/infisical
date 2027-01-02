package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/secretsmanager/webhook/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct {
	conn pgtx.Conn
}

// NewPostgres returns the Store backed by the webhooks table.
func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const selectJoined = `
	SELECT w.id, w."secretPath", w.type, w."isDisabled", w."lastStatus", w."lastRunErrorMessage",
	       w."encryptedUrl", w."encryptedPassKey", w."filteredEvents", w."createdAt", w."updatedAt",
	       e.id AS "envId", e.slug AS "envSlug", e.name AS "envName", e."projectId"
	FROM webhooks w
	JOIN project_environments e ON e.id = w."envId"
	WHERE e."deleteAfter" IS NULL`

type row struct {
	ID                  uuid.UUID `db:"id"`
	SecretPath          string    `db:"secretPath"`
	Type                *string   `db:"type"`
	IsDisabled          bool      `db:"isDisabled"`
	LastStatus          *string   `db:"lastStatus"`
	LastRunErrorMessage *string   `db:"lastRunErrorMessage"`
	EncryptedURL        []byte    `db:"encryptedUrl"`
	EncryptedPassKey    []byte    `db:"encryptedPassKey"`
	FilteredEvents      []string  `db:"filteredEvents"`
	CreatedAt           time.Time `db:"createdAt"`
	UpdatedAt           time.Time `db:"updatedAt"`
	EnvID               uuid.UUID `db:"envId"`
	EnvSlug             string    `db:"envSlug"`
	EnvName             string    `db:"envName"`
	ProjectID           string    `db:"projectId"`
}

func (r *row) model() *models.Webhook {
	hookType := models.TypeGeneral
	if r.Type != nil {
		hookType = models.Type(*r.Type)
	}
	return models.Restore(models.Record{
		ID: r.ID, ProjectID: r.ProjectID, Environment: models.Environment{ID: r.EnvID, Slug: r.EnvSlug, Name: r.EnvName},
		SecretPath: r.SecretPath, Type: hookType, IsDisabled: r.IsDisabled, LastStatus: r.LastStatus,
		LastRunErrorMessage: r.LastRunErrorMessage, EncryptedURL: r.EncryptedURL, EncryptedPassKey: r.EncryptedPassKey,
		FilteredEvents: r.FilteredEvents, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
	})
}

func dbErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query webhooks").WithErrf("%s: %w", op, err)
}

func (s *postgres) findOne(ctx context.Context, q pg.Querier, id uuid.UUID, op string) (*models.Webhook, error) {
	rows, err := q.Query(ctx, selectJoined+` AND w.id = @id`, pgx.NamedArgs{"id": id})
	if err != nil {
		return nil, dbErr(op, err)
	}
	r, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[row])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if err != nil {
		return nil, dbErr(op, err)
	}
	return r.model(), nil
}

func (s *postgres) Create(ctx context.Context, hook *models.Webhook) (*models.Webhook, error) {
	rec := hook.Record()
	_, err := s.conn.Writer().Exec(ctx, `
		INSERT INTO webhooks (id, "envId", "secretPath", type, "isDisabled", "encryptedUrl", "encryptedPassKey", "filteredEvents")
		VALUES (@id, @envId, @secretPath, @type, @isDisabled, @encryptedUrl, @encryptedPassKey, @filteredEvents)`,
		pgx.NamedArgs{
			"id": rec.ID, "envId": rec.Environment.ID, "secretPath": rec.SecretPath, "type": string(rec.Type),
			"isDisabled": rec.IsDisabled, "encryptedUrl": rec.EncryptedURL, "encryptedPassKey": rec.EncryptedPassKey,
			"filteredEvents": rec.FilteredEvents,
		})
	if err != nil {
		return nil, dbErr("webhook.Create", err)
	}
	// Read back on the writer so the row just inserted is visible.
	return s.findOne(ctx, s.conn.Writer(), rec.ID, "webhook.Create")
}

func (s *postgres) FindByID(ctx context.Context, id uuid.UUID) (*models.Webhook, error) {
	return s.findOne(ctx, s.conn.Reader(pgtx.Replica), id, "webhook.FindByID")
}

func (s *postgres) List(ctx context.Context, projectID, environment, secretPath string) ([]*models.Webhook, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, selectJoined+`
		AND e."projectId" = @projectId
		AND (@environment = '' OR e.slug = @environment)
		AND (@secretPath = '' OR w."secretPath" = @secretPath)
		ORDER BY w."createdAt" ASC`,
		pgx.NamedArgs{"projectId": projectID, "environment": environment, "secretPath": secretPath})
	if err != nil {
		return nil, dbErr("webhook.List", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[row])
	if err != nil {
		return nil, dbErr("webhook.List", err)
	}
	out := make([]*models.Webhook, len(found))
	for i := range found {
		out[i] = found[i].model()
	}
	return out, nil
}

func (s *postgres) CountByProject(ctx context.Context, projectID string) (int, error) {
	var n int
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `
		SELECT count(w.id) FROM webhooks w JOIN project_environments e ON e.id = w."envId"
		WHERE e."projectId" = @projectId AND e."deleteAfter" IS NULL`,
		pgx.NamedArgs{"projectId": projectID}).Scan(&n)
	if err != nil {
		return 0, dbErr("webhook.CountByProject", err)
	}
	return n, nil
}

func (s *postgres) FindEnvironment(ctx context.Context, projectID, slug string) (*models.Environment, error) {
	var env models.Environment
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx,
		`SELECT id, slug, name FROM project_environments WHERE "projectId" = @projectId AND slug = @slug LIMIT 1`,
		pgx.NamedArgs{"projectId": projectID, "slug": slug}).Scan(&env.ID, &env.Slug, &env.Name)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if err != nil {
		return nil, dbErr("webhook.FindEnvironment", err)
	}
	return &env, nil
}

func (s *postgres) Save(ctx context.Context, hook *models.Webhook) (*models.Webhook, error) {
	rec := hook.Record()
	_, err := s.conn.Writer().Exec(ctx, `
		UPDATE webhooks SET "isDisabled" = @isDisabled, "filteredEvents" = @filteredEvents,
		       "lastStatus" = @lastStatus, "lastRunErrorMessage" = @lastRunErrorMessage, "updatedAt" = now()
		WHERE id = @id`,
		pgx.NamedArgs{
			"id": rec.ID, "isDisabled": rec.IsDisabled, "filteredEvents": rec.FilteredEvents,
			"lastStatus": rec.LastStatus, "lastRunErrorMessage": rec.LastRunErrorMessage,
		})
	if err != nil {
		return nil, dbErr("webhook.Save", err)
	}
	return s.findOne(ctx, s.conn.Writer(), rec.ID, "webhook.Save")
}

func (s *postgres) Delete(ctx context.Context, id uuid.UUID) (*models.Webhook, error) {
	hook, err := s.findOne(ctx, s.conn.Writer(), id, "webhook.Delete")
	if err != nil || hook == nil {
		return hook, err
	}
	if _, err := s.conn.Writer().Exec(ctx, `DELETE FROM webhooks WHERE id = @id`, pgx.NamedArgs{"id": id}); err != nil {
		return nil, dbErr("webhook.Delete", err)
	}
	return hook, nil
}
