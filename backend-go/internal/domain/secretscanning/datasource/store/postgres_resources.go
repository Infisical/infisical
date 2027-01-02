package store

import (
	"context"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/secretscanning/datasource/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/pg/sqlfilter"
)

func (p *Postgres) ListResources(ctx context.Context, dataSourceID uuid.UUID) ([]models.Resource, error) {
	rows, err := p.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT id, "externalId", name, "dataSourceId", "createdAt", "updatedAt"
		FROM secret_scanning_resources WHERE "dataSourceId" = @id`, pgx.NamedArgs{"id": dataSourceID})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list Secret Scanning Resources").WithErrf("datasource.ListResources(%s): %w", dataSourceID, err)
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (models.Resource, error) {
		var r models.Resource
		err := row.Scan(&r.ID, &r.ExternalID, &r.Name, &r.DataSourceID, &r.CreatedAt, &r.UpdatedAt)
		return r, err
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list Secret Scanning Resources").WithErrf("datasource.ListResources(%s): %w", dataSourceID, err)
	}
	return out, nil
}

// resourceOrder mirrors the TS DAL's sort; every order ends on the id so pages never repeat or skip rows.
func resourceOrder(filter models.ResourceFilter) string {
	dir, opposite := "ASC", "DESC"
	if filter.Descending {
		dir, opposite = "DESC", "ASC"
	}
	switch filter.OrderBy {
	case models.ResourceOrderByStatus:
		return `CASE
				WHEN "lastScan".status = 'failed' THEN 0
				WHEN "lastScan".status = 'scanning' THEN 2
				WHEN "lastScan".status = 'queued' THEN 3
				WHEN "lastScan".status IS NULL THEN 4
				WHEN unresolved.count > 0 THEN 1
				ELSE 5
			END ` + dir + `, "unresolvedFindings" ` + opposite + `, r.id ` + dir
	case models.ResourceOrderByLastScanned:
		return `"lastStartedScan"."startedAt" ` + dir + ` NULLS LAST, r.id ` + dir
	default:
		return `LOWER(r.name) ` + dir + `, r.id ` + dir
	}
}

func (p *Postgres) ListResourceSummaries(ctx context.Context, dataSourceID uuid.UUID, filter models.ResourceFilter) ([]models.ResourceSummary, int, error) {
	args := pgx.NamedArgs{"id": dataSourceID, "search": "%" + sqlfilter.EscapeLike(filter.Search) + "%", "hasSearch": filter.Search != "",
		"offset": filter.Offset, "limit": filter.Limit}
	where := `r."dataSourceId" = @id AND (NOT @hasSearch OR r.name ILIKE @search)`
	fail := func(err error) ([]models.ResourceSummary, int, error) {
		return nil, 0, errutil.DatabaseErr("Failed to list Secret Scanning Resources").WithErrf("datasource.ListResourceSummaries(%s): %w", dataSourceID, err)
	}
	reader := p.conn.Reader(pgtx.Replica)
	rows, err := reader.Query(ctx, `
		SELECT r.id, r."externalId", r.name, r."dataSourceId", r."createdAt", r."updatedAt",
			"lastScan".status, "lastScan"."statusMessage", "lastStartedScan"."startedAt", unresolved.count AS "unresolvedFindings"
		FROM secret_scanning_resources r
		LEFT JOIN LATERAL (SELECT status, "statusMessage", "createdAt" FROM secret_scanning_scans
			WHERE "resourceId" = r.id ORDER BY "createdAt" DESC LIMIT 1) AS "lastScan" ON TRUE
		LEFT JOIN LATERAL (SELECT "startedAt" FROM secret_scanning_scans
			WHERE "resourceId" = r.id AND "startedAt" IS NOT NULL ORDER BY "startedAt" DESC LIMIT 1) AS "lastStartedScan" ON TRUE
		LEFT JOIN LATERAL (
			SELECT COUNT(*)::int AS count FROM secret_scanning_findings AS f
			WHERE f.status = 'unresolved' AND f.id IN (
				SELECT l."findingId" FROM secret_scanning_finding_locations AS l WHERE l."resourceId" = r.id
				UNION ALL
				SELECT u.id FROM secret_scanning_findings AS u
				WHERE u."resourceId" = r.id AND NOT EXISTS (SELECT 1 FROM secret_scanning_finding_locations AS ul WHERE ul."findingId" = u.id)
			)
		) AS unresolved ON TRUE
		WHERE `+where+`
		ORDER BY `+resourceOrder(filter)+`
		OFFSET @offset LIMIT @limit`, args)
	if err != nil {
		return fail(err)
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (models.ResourceSummary, error) {
		var r models.ResourceSummary
		err := row.Scan(&r.ID, &r.ExternalID, &r.Name, &r.DataSourceID, &r.CreatedAt, &r.UpdatedAt,
			&r.LastScanStatus, &r.LastScanStatusMessage, &r.LastScannedAt, &r.UnresolvedFindings)
		return r, err
	})
	if err != nil {
		return fail(err)
	}
	var total int
	if err := reader.QueryRow(ctx, `SELECT count(r.id) FROM secret_scanning_resources r WHERE `+where, args).Scan(&total); err != nil {
		return fail(err)
	}
	return out, total, nil
}

const scanRecordColumns = `s.id, s.status, s."statusMessage", s.type, s."resourceId", s."createdAt", s."startedAt",
	s."triggeredByUserId", s."completedAt", s.trigger`

func (p *Postgres) ListScanRecords(ctx context.Context, dataSourceID uuid.UUID) ([]models.ScanRecord, error) {
	rows, err := p.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+scanRecordColumns+`
		FROM secret_scanning_scans s
		JOIN secret_scanning_resources r ON r.id = s."resourceId"
		WHERE r."dataSourceId" = @id`, pgx.NamedArgs{"id": dataSourceID})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list Secret Scanning Scans").WithErrf("datasource.ListScanRecords(%s): %w", dataSourceID, err)
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (models.ScanRecord, error) {
		var s models.ScanRecord
		err := row.Scan(&s.ID, &s.Status, &s.StatusMessage, &s.Type, &s.ResourceID, &s.CreatedAt, &s.StartedAt,
			&s.TriggeredByUserID, &s.CompletedAt, &s.Trigger)
		return s, err
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list Secret Scanning Scans").WithErrf("datasource.ListScanRecords(%s): %w", dataSourceID, err)
	}
	return out, nil
}

// ListScansWithFindings counts each finding a scan located once, as the TS DAL nests them by finding id.
func (p *Postgres) ListScansWithFindings(ctx context.Context, dataSourceID uuid.UUID) ([]models.ScanWithFindings, error) {
	rows, err := p.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+scanRecordColumns+`,
			(SELECT count(DISTINCT f.id) FILTER (WHERE f.status = 'unresolved') FROM secret_scanning_finding_locations l
				JOIN secret_scanning_findings f ON f.id = l."findingId" WHERE l."scanId" = s.id)::int,
			(SELECT count(DISTINCT f.id) FILTER (WHERE f.status <> 'unresolved') FROM secret_scanning_finding_locations l
				JOIN secret_scanning_findings f ON f.id = l."findingId" WHERE l."scanId" = s.id)::int,
			r.name
		FROM secret_scanning_scans s
		JOIN secret_scanning_resources r ON r.id = s."resourceId"
		WHERE r."dataSourceId" = @id`, pgx.NamedArgs{"id": dataSourceID})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list Secret Scanning Scans").WithErrf("datasource.ListScansWithFindings(%s): %w", dataSourceID, err)
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (models.ScanWithFindings, error) {
		var s models.ScanWithFindings
		err := row.Scan(&s.ID, &s.Status, &s.StatusMessage, &s.Type, &s.ResourceID, &s.CreatedAt, &s.StartedAt,
			&s.TriggeredByUserID, &s.CompletedAt, &s.Trigger, &s.UnresolvedFindings, &s.ResolvedFindings, &s.ResourceName)
		return s, err
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list Secret Scanning Scans").WithErrf("datasource.ListScansWithFindings(%s): %w", dataSourceID, err)
	}
	return out, nil
}
