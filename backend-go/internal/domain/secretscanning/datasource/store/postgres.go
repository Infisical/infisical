package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/secretscanning/datasource/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) *Postgres { return &Postgres{conn: conn} }

var _ Store = (*Postgres)(nil)

const dataSourceColumns = `ds.id, ds."externalId", ds.name, ds.description, ds.type, ds.config, ds."connectionId", ac.app, ac.name,
	ds."isAutoScanEnabled", ds."projectId", ds."createdAt", ds."updatedAt", ds."isDisconnected",
	ds."isHistoricalScanEnabled", ds."isScanNewCommitsEnabled", ds."isDiscoveryEnabled", ds."encryptedCredentials" IS NOT NULL
	FROM secret_scanning_data_sources ds
	JOIN app_connections ac ON ac.id = ds."connectionId"`

func scanDataSource(row pgx.CollectableRow) (models.DataSource, error) {
	var ds models.DataSource
	var typ string
	var config []byte
	var conn models.Connection
	err := row.Scan(&ds.ID, &ds.ExternalID, &ds.Name, &ds.Description, &typ, &config, &ds.ConnectionID, &conn.App, &conn.Name,
		&ds.IsAutoScanEnabled, &ds.ProjectID, &ds.CreatedAt, &ds.UpdatedAt, &ds.IsDisconnected,
		&ds.IsHistoricalScanEnabled, &ds.IsScanNewCommitsEnabled, &ds.IsDiscoveryEnabled, &ds.HasCredentials)
	if err != nil {
		return ds, err
	}
	ds.Type, ds.Config = models.Type(typ), json.RawMessage(config)
	conn.ID = *ds.ConnectionID
	ds.Connection = &conn
	return ds, nil
}

func (p *Postgres) ListByProjectID(ctx context.Context, projectID string, typ models.Type) ([]models.DataSource, error) {
	rows, err := p.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+dataSourceColumns+`
		WHERE ds."projectId" = @projectId AND (@type = '' OR ds.type = @type)
		ORDER BY ds."createdAt", ds.id`, pgx.NamedArgs{"projectId": projectID, "type": string(typ)})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list Secret Scanning Data Sources").WithErrf("datasource.ListByProjectID(project=%s): %w", projectID, err)
	}
	out, err := pgx.CollectRows(rows, scanDataSource)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list Secret Scanning Data Sources").WithErrf("datasource.ListByProjectID(project=%s): %w", projectID, err)
	}
	return out, nil
}

func (p *Postgres) FindByID(ctx context.Context, id uuid.UUID) (*models.DataSource, error) {
	return p.findOne(ctx, "datasource.FindByID", `WHERE ds.id = @id`, pgx.NamedArgs{"id": id})
}

func (p *Postgres) FindByName(ctx context.Context, projectID, name string) (*models.DataSource, error) {
	return p.findOne(ctx, "datasource.FindByName", `WHERE ds."projectId" = @projectId AND ds.name = @name`,
		pgx.NamedArgs{"projectId": projectID, "name": name})
}

func (p *Postgres) findOne(ctx context.Context, op, where string, args pgx.NamedArgs) (*models.DataSource, error) {
	rows, err := p.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+dataSourceColumns+` `+where+` LIMIT 1`, args)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find Secret Scanning Data Source").WithErrf("%s: %w", op, err)
	}
	ds, err := pgx.CollectOneRow(rows, scanDataSource)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find Secret Scanning Data Source").WithErrf("%s: %w", op, err)
	}
	return &ds, nil
}

func (p *Postgres) ListScans(ctx context.Context, dataSourceIDs []uuid.UUID) ([]models.Scan, error) {
	rows, err := p.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT r."dataSourceId", s.status, s."statusMessage", s."createdAt", s."startedAt"
		FROM secret_scanning_scans s
		JOIN secret_scanning_resources r ON r.id = s."resourceId"
		WHERE r."dataSourceId" = ANY(@ids)`, pgx.NamedArgs{"ids": dataSourceIDs})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list Secret Scanning Scans").WithErrf("datasource.ListScans: %w", err)
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (models.Scan, error) {
		var s models.Scan
		var started *time.Time
		err := row.Scan(&s.DataSourceID, &s.Status, &s.StatusMessage, &s.CreatedAt, &started)
		s.StartedAt = started
		return s, err
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list Secret Scanning Scans").WithErrf("datasource.ListScans: %w", err)
	}
	return out, nil
}

func (p *Postgres) CountResources(ctx context.Context, dataSourceIDs []uuid.UUID) (map[uuid.UUID]int, error) {
	return p.counts(ctx, "datasource.CountResources", `
		SELECT "dataSourceId", count(*) FROM secret_scanning_resources WHERE "dataSourceId" = ANY(@ids) GROUP BY "dataSourceId"`, dataSourceIDs)
}

// CountUnresolvedFindings counts each unresolved finding once per data source it was located in, plus findings
// from before locations existed, which only point at their first resource.
func (p *Postgres) CountUnresolvedFindings(ctx context.Context, dataSourceIDs []uuid.UUID) (map[uuid.UUID]int, error) {
	return p.counts(ctx, "datasource.CountUnresolvedFindings", `
		SELECT "dataSourceId", sum(count)::int FROM (
			SELECT r."dataSourceId", count(DISTINCT f.id) AS count
			FROM secret_scanning_finding_locations l
			JOIN secret_scanning_findings f ON f.id = l."findingId"
			JOIN secret_scanning_resources r ON r.id = l."resourceId"
			WHERE r."dataSourceId" = ANY(@ids) AND f.status = 'unresolved'
			GROUP BY r."dataSourceId"
			UNION ALL
			SELECT r."dataSourceId", count(*) AS count
			FROM secret_scanning_findings f
			JOIN secret_scanning_resources r ON r.id = f."resourceId"
			WHERE r."dataSourceId" = ANY(@ids) AND f.status = 'unresolved'
				AND NOT EXISTS (SELECT 1 FROM secret_scanning_finding_locations l WHERE l."findingId" = f.id)
			GROUP BY r."dataSourceId"
		) counts GROUP BY "dataSourceId"`, dataSourceIDs)
}

func (p *Postgres) counts(ctx context.Context, op, sql string, ids []uuid.UUID) (map[uuid.UUID]int, error) {
	rows, err := p.conn.Reader(pgtx.Replica).Query(ctx, sql, pgx.NamedArgs{"ids": ids})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to count Secret Scanning Data Source details").WithErrf("%s: %w", op, err)
	}
	defer rows.Close()
	out := map[uuid.UUID]int{}
	for rows.Next() {
		var id uuid.UUID
		var n int
		if err := rows.Scan(&id, &n); err != nil {
			return nil, errutil.DatabaseErr("Failed to count Secret Scanning Data Source details").WithErrf("%s: %w", op, err)
		}
		out[id] = n
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("Failed to count Secret Scanning Data Source details").WithErrf("%s: %w", op, err)
	}
	return out, nil
}
