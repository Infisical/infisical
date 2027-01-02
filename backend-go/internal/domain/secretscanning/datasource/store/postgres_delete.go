package store

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/secretscanning/datasource/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// detachStatementTimeoutMS bounds each batch, as the TS DAL does, so a batch never holds the project lock for long.
const detachStatementTimeout = `SET LOCAL statement_timeout = 60000`

func (p *Postgres) FindResource(ctx context.Context, dataSourceID, resourceID uuid.UUID) (*models.Resource, error) {
	var r models.Resource
	// Primary: the delete that follows acts on this row.
	err := p.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT id, "externalId", name, "dataSourceId", "createdAt", "updatedAt"
		FROM secret_scanning_resources WHERE id = @id AND "dataSourceId" = @dataSourceId`,
		pgx.NamedArgs{"id": resourceID, "dataSourceId": dataSourceID}).Scan(&r.ID, &r.ExternalID, &r.Name, &r.DataSourceID, &r.CreatedAt, &r.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find Secret Scanning Resource").WithErrf("datasource.FindResource(id=%s): %w", resourceID, err)
	}
	return &r, nil
}

func (p *Postgres) DetachFindings(ctx context.Context, projectID string, scope models.DetachScope, limit int) (int, error) {
	fail := func(err error) (int, error) {
		return 0, errutil.DatabaseErr("Failed to detach Secret Scanning Finding resources").WithErrf("datasource.DetachFindings(project=%s): %w", projectID, err)
	}
	w := p.conn.Writer()
	if limit > 0 {
		if _, err := w.Exec(ctx, detachStatementTimeout); err != nil {
			return fail(err)
		}
	}
	// Only the project's lock, never a resource's: scans take a resource's lock and then this one.
	if err := p.conn.LockID(ctx, keystore.PgLockSecretScanningFindingValues(projectID)); err != nil {
		return fail(err)
	}

	// Read under the lock, which a scan holds while it saves findings, so no resource with findings is missed.
	resourceIDs := scope.ResourceIDs
	if scope.DataSourceID != nil {
		rows, err := w.Query(ctx, `SELECT id FROM secret_scanning_resources WHERE "dataSourceId" = @id`, pgx.NamedArgs{"id": *scope.DataSourceID})
		if err != nil {
			return fail(err)
		}
		if resourceIDs, err = pgx.CollectRows(rows, pgx.RowTo[uuid.UUID]); err != nil {
			return fail(err)
		}
	}
	if len(resourceIDs) == 0 {
		return 0, nil
	}

	query := `SELECT id FROM secret_scanning_findings
		WHERE "resourceId" = ANY(@resourceIds)
		   OR id IN (SELECT "findingId" FROM secret_scanning_finding_locations WHERE "resourceId" = ANY(@resourceIds))
		ORDER BY id FOR UPDATE`
	args := pgx.NamedArgs{"resourceIds": resourceIDs}
	if limit > 0 {
		query = `SELECT id FROM secret_scanning_findings
		WHERE "resourceId" = ANY(@resourceIds)
		   OR id IN (SELECT "findingId" FROM secret_scanning_finding_locations WHERE "resourceId" = ANY(@resourceIds))
		ORDER BY id LIMIT @limit FOR UPDATE`
		args["limit"] = limit
	}
	rows, err := w.Query(ctx, query, args)
	if err != nil {
		return fail(err)
	}
	findingIDs, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if err != nil {
		return fail(err)
	}
	if len(findingIDs) == 0 {
		return 0, nil
	}
	args = pgx.NamedArgs{"resourceIds": resourceIDs, "findingIds": findingIDs, "completed": models.ScanStatusCompleted}

	if _, err := w.Exec(ctx, `DELETE FROM secret_scanning_finding_locations
		WHERE "resourceId" = ANY(@resourceIds) AND "findingId" = ANY(@findingIds)`, args); err != nil {
		return fail(err)
	}
	if _, err := w.Exec(ctx, `DELETE FROM secret_scanning_findings f
		WHERE f.id = ANY(@findingIds) AND NOT EXISTS (SELECT 1 FROM secret_scanning_finding_locations l WHERE l."findingId" = f.id)`, args); err != nil {
		return fail(err)
	}
	if _, err := w.Exec(ctx, `UPDATE secret_scanning_findings AS f
		SET "resourceId" = l."resourceId", "scanId" = l."scanId", fingerprint = l.fingerprint, details = l.details
		FROM (
			SELECT DISTINCT ON (l."findingId") l."findingId", l."resourceId", l."scanId", l.fingerprint, l.details
			FROM secret_scanning_finding_locations AS l
			JOIN secret_scanning_scans AS s ON s.id = l."scanId"
			WHERE l."findingId" = ANY(@findingIds)
			ORDER BY l."findingId", (s.status = @completed) DESC, l."createdAt", l.id
		) AS l
		WHERE f.id = l."findingId" AND f."resourceId" = ANY(@resourceIds)`, args); err != nil {
		return fail(err)
	}
	return len(findingIDs), nil
}

func (p *Postgres) DeleteDataSource(ctx context.Context, id uuid.UUID) error {
	if _, err := p.conn.Writer().Exec(ctx, `DELETE FROM secret_scanning_data_sources WHERE id = @id`, pgx.NamedArgs{"id": id}); err != nil {
		return errutil.DatabaseErr("Failed to delete Secret Scanning Data Source").WithErrf("datasource.DeleteDataSource(id=%s): %w", id, err)
	}
	return nil
}

func (p *Postgres) DeleteResource(ctx context.Context, id uuid.UUID) error {
	if _, err := p.conn.Writer().Exec(ctx, `DELETE FROM secret_scanning_resources WHERE id = @id`, pgx.NamedArgs{"id": id}); err != nil {
		return errutil.DatabaseErr("Failed to delete Secret Scanning Resource").WithErrf("datasource.DeleteResource(id=%s): %w", id, err)
	}
	return nil
}
