package store

import (
	"context"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/projectaccessrequest/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct{ conn pgtx.Conn }

// NewPostgres returns the Store backed by the project_access_requests table.
func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

type row struct {
	ProjectID       string    `db:"projectId"`
	RequesterUserID uuid.UUID `db:"requesterUserId"`
	Status          string    `db:"status"`
	Comment         *string   `db:"comment"`
	CreatedAt       time.Time `db:"createdAt"`
}

func (s *postgres) UpsertPending(ctx context.Context, request *models.Request) (*models.Request, error) {
	rec := request.Record()
	rows, err := s.conn.Writer().Query(ctx, `
		INSERT INTO project_access_requests ("projectId", "requesterUserId", status, comment)
		VALUES (@projectId, @requesterUserId, @status, @comment)
		ON CONFLICT ("projectId", "requesterUserId")
		DO UPDATE SET status = EXCLUDED.status, comment = EXCLUDED.comment, "createdAt" = now()
		RETURNING "projectId", "requesterUserId", status, comment, "createdAt"`,
		pgx.NamedArgs{
			"projectId": rec.ProjectID, "requesterUserId": rec.RequesterUserID,
			"status": string(rec.Status), "comment": rec.Comment,
		})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to upsert pending project access request").WithErrf("projectaccessrequest.UpsertPending: %w", err)
	}
	r, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[row])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to upsert pending project access request").WithErrf("projectaccessrequest.UpsertPending: %w", err)
	}
	return models.Restore(models.Record{
		ProjectID: r.ProjectID, RequesterUserID: r.RequesterUserID, Status: models.Status(r.Status),
		Comment: r.Comment, CreatedAt: r.CreatedAt,
	}), nil
}

func (s *postgres) ListPendingInOrg(ctx context.Context, requesterUserID, orgID uuid.UUID) ([]models.Pending, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT r."projectId", r."createdAt"
		FROM project_access_requests r JOIN projects p ON p.id = r."projectId"
		WHERE r."requesterUserId" = @requesterUserId AND r.status = @status AND p."orgId" = @orgId`,
		pgx.NamedArgs{"requesterUserId": requesterUserID, "status": string(models.StatusPending), "orgId": orgID})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list project access requests").WithErrf("projectaccessrequest.ListPendingInOrg: %w", err)
	}
	pending, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (models.Pending, error) {
		var p models.Pending
		err := r.Scan(&p.ProjectID, &p.CreatedAt)
		return p, err
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list project access requests").WithErrf("projectaccessrequest.ListPendingInOrg: %w", err)
	}
	return pending, nil
}
