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

	"github.com/infisical/api/internal/domain/secretscanning/finding/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) *Postgres { return &Postgres{conn: conn} }

const findingColumns = `f.id, f.rule, f.severity, f.status, f."triageComment", f.fingerprint, f.details, f."scanId",
	f."resourceId", f.confidence, f."triagedByUserId", f."triagedAt", f."resolvedAt", f."lastDetectedAt",
	f."createdByScanId", f."createdAt", f."updatedAt"`

const baseFindingQuery = `FROM secret_scanning_findings f
	JOIN secret_scanning_resources r ON r.id = f."resourceId"
	JOIN secret_scanning_data_sources ds ON ds.id = r."dataSourceId"`

// detailsSelect lists every resource a finding was found in, the one named by @firstResourceId (or the scan's
// resource, or one of @firstDataSourceId) first, so a link from a resource's alert or check opens on it.
const detailsSelect = `SELECT ` + findingColumns + `, ds."projectId", ds.id AS "dataSourceId", ds.name AS "dataSourceName",
	ds.type AS "dataSourceType", r.name AS "resourceName",
	(SELECT count(*)::int FROM secret_scanning_finding_locations l WHERE l."findingId" = f.id) AS "locationCount",
	COALESCE(
		(SELECT json_agg(json_build_object(
				'id', lr.id, 'name', lr.name, 'dataSourceId', lds.id, 'dataSourceName', lds.name,
				'dataSourceType', lds.type, 'locationCount', lc.count)
			ORDER BY lr.id = COALESCE(@firstResourceId::uuid, (SELECT s."resourceId" FROM secret_scanning_scans s WHERE s.id = @firstScanId::uuid)) DESC NULLS LAST,
				lds.id = @firstDataSourceId::uuid DESC NULLS LAST, lc.count DESC, lr.name, lr.id)
		FROM (SELECT l."resourceId", count(*)::int AS count FROM secret_scanning_finding_locations l
			WHERE l."findingId" = f.id GROUP BY l."resourceId") lc
		JOIN secret_scanning_resources lr ON lr.id = lc."resourceId"
		JOIN secret_scanning_data_sources lds ON lds.id = lr."dataSourceId"),
		json_build_array(json_build_object('id', r.id, 'name', r.name, 'dataSourceId', ds.id,
			'dataSourceName', ds.name, 'dataSourceType', ds.type, 'locationCount', 0))
	) AS resources ` + baseFindingQuery

type findingRow struct {
	ID              uuid.UUID       `db:"id"`
	Rule            string          `db:"rule"`
	Severity        string          `db:"severity"`
	Status          string          `db:"status"`
	TriageComment   *string         `db:"triageComment"`
	Fingerprint     string          `db:"fingerprint"`
	Details         json.RawMessage `db:"details"`
	ScanID          uuid.UUID       `db:"scanId"`
	ResourceID      uuid.UUID       `db:"resourceId"`
	Confidence      *string         `db:"confidence"`
	TriagedByUserID *uuid.UUID      `db:"triagedByUserId"`
	TriagedAt       *time.Time      `db:"triagedAt"`
	ResolvedAt      *time.Time      `db:"resolvedAt"`
	LastDetectedAt  time.Time       `db:"lastDetectedAt"`
	CreatedByScanID *uuid.UUID      `db:"createdByScanId"`
	CreatedAt       time.Time       `db:"createdAt"`
	UpdatedAt       time.Time       `db:"updatedAt"`
}

func (r findingRow) model() models.Finding {
	return models.Finding{
		ID: r.ID, Rule: r.Rule, Severity: r.Severity, Status: r.Status, TriageComment: r.TriageComment,
		Fingerprint: r.Fingerprint, Details: r.Details, ScanID: r.ScanID, ResourceID: r.ResourceID,
		Confidence: r.Confidence, TriagedByUserID: r.TriagedByUserID, TriagedAt: r.TriagedAt, ResolvedAt: r.ResolvedAt,
		LastDetectedAt: r.LastDetectedAt, CreatedByScanID: r.CreatedByScanID, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
	}
}

type detailsRow struct {
	findingRow
	ProjectID      string            `db:"projectId"`
	DataSourceID   uuid.UUID         `db:"dataSourceId"`
	DataSourceName string            `db:"dataSourceName"`
	DataSourceType string            `db:"dataSourceType"`
	ResourceName   string            `db:"resourceName"`
	LocationCount  int               `db:"locationCount"`
	Resources      []models.Resource `db:"resources"`
}

func (r detailsRow) model() models.FindingDetails {
	return models.FindingDetails{
		Finding: r.findingRow.model(), ProjectID: r.ProjectID, DataSourceID: r.DataSourceID,
		DataSourceName: r.DataSourceName, DataSourceType: r.DataSourceType, ResourceName: r.ResourceName,
		LocationCount: r.LocationCount, Resources: r.Resources,
	}
}

// filterClause narrows to a project's findings. A finding is in a resource or data source through its locations;
// one with no location at all is in the resource it names.
func filterClause(projectID string, f models.ListFilter, args pgx.NamedArgs) string {
	args["projectId"] = projectID
	where := []string{`ds."projectId" = @projectId`}
	if f.Status != nil {
		args["status"] = *f.Status
		where = append(where, `f.status = @status`)
	}
	const unlocated = `NOT EXISTS (SELECT 1 FROM secret_scanning_finding_locations l WHERE l."findingId" = f.id)`
	if f.ResourceID != nil {
		args["resourceId"] = *f.ResourceID
		where = append(where, `(EXISTS (SELECT 1 FROM secret_scanning_finding_locations l
			WHERE l."findingId" = f.id AND l."resourceId" = @resourceId)
			OR (f."resourceId" = @resourceId AND `+unlocated+`))`)
	}
	if f.DataSourceID != nil {
		args["dataSourceId"] = *f.DataSourceID
		const inDataSource = `IN (SELECT id FROM secret_scanning_resources WHERE "dataSourceId" = @dataSourceId)`
		where = append(where, `(EXISTS (SELECT 1 FROM secret_scanning_finding_locations l
			WHERE l."findingId" = f.id AND l."resourceId" `+inDataSource+`)
			OR (f."resourceId" `+inDataSource+` AND `+unlocated+`))`)
	}
	if f.ScanID != nil {
		args["scanId"] = *f.ScanID
		where = append(where, `EXISTS (SELECT 1 FROM secret_scanning_finding_locations l
			WHERE l."findingId" = f.id AND l."scanId" = @scanId)`)
	}
	return " WHERE " + strings.Join(where, " AND ")
}

func orderClause(f models.ListFilter) string {
	dir := "ASC"
	if f.Descending {
		dir = "DESC"
	}
	var by string
	switch f.OrderBy {
	case models.OrderByRule:
		by = "f.rule"
	case models.OrderByResourceName:
		by = "r.name"
	case models.OrderByAuthor:
		by = `f.details->>'author'`
	case models.OrderByStatus:
		cases := make([]string, len(models.StatusSortOrder))
		for i, s := range models.StatusSortOrder {
			cases[i] = fmt.Sprintf("WHEN '%s' THEN %d", s, i)
		}
		by = "CASE f.status " + strings.Join(cases, " ") + " END"
	case models.OrderByCreatedAt:
		by = `f."createdAt"`
	case models.OrderByLocationCount:
		by = `(SELECT count(*) FROM secret_scanning_finding_locations l WHERE l."findingId" = f.id)`
	default:
		by = `f."lastDetectedAt"`
	}
	// a unique tiebreaker keeps rows from repeating or vanishing across pages when sort values tie
	return fmt.Sprintf(" ORDER BY %s %s, f.id %s", by, dir, dir)
}

func (s *Postgres) ListByProjectID(ctx context.Context, projectID string, filter models.ListFilter) ([]models.FindingDetails, int, error) {
	args := pgx.NamedArgs{"firstResourceId": filter.ResourceID, "firstDataSourceId": filter.DataSourceID, "firstScanId": filter.ScanID,
		"offset": filter.Offset, "limit": filter.Limit}
	where := filterClause(projectID, filter, args)
	db := s.conn.Reader(pgtx.Replica)
	rows, err := db.Query(ctx, detailsSelect+where+orderClause(filter)+" OFFSET @offset LIMIT @limit", args)
	if err != nil {
		return nil, 0, errutil.DatabaseErr("Failed to list Secret Scanning findings").WithErrf("finding.ListByProjectID(project=%s): %w", projectID, err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[detailsRow])
	if err != nil {
		return nil, 0, errutil.DatabaseErr("Failed to list Secret Scanning findings").WithErrf("finding.ListByProjectID(project=%s) scan: %w", projectID, err)
	}
	var total int
	if err := db.QueryRow(ctx, `SELECT count(f.id)::int `+baseFindingQuery+where, args).Scan(&total); err != nil {
		return nil, 0, errutil.DatabaseErr("Failed to count Secret Scanning findings").WithErrf("finding.ListByProjectID(project=%s) count: %w", projectID, err)
	}
	out := make([]models.FindingDetails, len(found))
	for i, r := range found {
		out[i] = r.model()
	}
	return out, total, nil
}

func (s *Postgres) CountByProjectID(ctx context.Context, projectID string, status string) (int, error) {
	args := pgx.NamedArgs{}
	var total int
	if err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT count(f.id)::int `+baseFindingQuery+
		filterClause(projectID, models.ListFilter{Status: &status}, args), args).Scan(&total); err != nil {
		return 0, errutil.DatabaseErr("Failed to count Secret Scanning findings").WithErrf("finding.CountByProjectID(project=%s): %w", projectID, err)
	}
	return total, nil
}

func (s *Postgres) FindByIDWithDetails(ctx context.Context, id uuid.UUID) (*models.FindingDetails, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, detailsSelect+` WHERE f.id = @id`,
		pgx.NamedArgs{"id": id, "firstResourceId": nil, "firstDataSourceId": nil, "firstScanId": nil})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find Secret Scanning finding").WithErrf("finding.FindByIDWithDetails(%s): %w", id, err)
	}
	row, err := pgx.CollectOneRow(rows, pgx.RowToStructByName[detailsRow])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find Secret Scanning finding").WithErrf("finding.FindByIDWithDetails(%s) scan: %w", id, err)
	}
	m := row.model()
	return &m, nil
}

func (s *Postgres) FindByIDOrLocationIDForUpdate(ctx context.Context, id uuid.UUID) (*models.Finding, error) {
	rows, err := s.conn.Writer().Query(ctx, `SELECT `+findingColumns+` FROM secret_scanning_findings f
		WHERE f.id = @id OR f.id IN (SELECT "findingId" FROM secret_scanning_finding_locations WHERE id = @id)
		ORDER BY f.id LIMIT 1 FOR UPDATE`, pgx.NamedArgs{"id": id})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find Secret Scanning finding").WithErrf("finding.FindByIDOrLocationIDForUpdate(%s): %w", id, err)
	}
	row, err := pgx.CollectOneRow(rows, pgx.RowToStructByName[findingRow])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find Secret Scanning finding").WithErrf("finding.FindByIDOrLocationIDForUpdate(%s) scan: %w", id, err)
	}
	m := row.model()
	return &m, nil
}

func (s *Postgres) Update(ctx context.Context, id uuid.UUID, p models.Patch) error {
	args := pgx.NamedArgs{"id": id}
	set := []string{`"updatedAt" = now()`}
	if p.Status != nil {
		args["status"] = *p.Status
		set = append(set, `status = @status`)
	}
	if p.TriageCommentSet {
		args["triageComment"] = p.TriageComment
		set = append(set, `"triageComment" = @triageComment`)
	}
	if p.Triaged {
		args["triagedAt"], args["triagedByUserId"] = p.TriagedAt, p.TriagedByUserID
		set = append(set, `"triagedAt" = @triagedAt`, `"triagedByUserId" = @triagedByUserId`)
	}
	if p.ResolvedAtSet {
		args["resolvedAt"] = p.ResolvedAt
		set = append(set, `"resolvedAt" = @resolvedAt`)
	}
	if _, err := s.conn.Writer().Exec(ctx, `UPDATE secret_scanning_findings SET `+strings.Join(set, ", ")+` WHERE id = @id`, args); err != nil {
		return errutil.DatabaseErr("Failed to update Secret Scanning finding").WithErrf("finding.Update(%s): %w", id, err)
	}
	return nil
}

type locationRow struct {
	ID           uuid.UUID       `db:"id"`
	FindingID    uuid.UUID       `db:"findingId"`
	ResourceID   uuid.UUID       `db:"resourceId"`
	ScanID       uuid.UUID       `db:"scanId"`
	Fingerprint  string          `db:"fingerprint"`
	Rule         string          `db:"rule"`
	Details      json.RawMessage `db:"details"`
	CreatedAt    time.Time       `db:"createdAt"`
	ResourceName string          `db:"resourceName"`
}

func (s *Postgres) ListLocations(ctx context.Context, findingID uuid.UUID, filter models.LocationFilter) ([]models.Location, int, error) {
	args := pgx.NamedArgs{"findingId": findingID, "offset": filter.Offset, "limit": filter.Limit}
	where := ` WHERE l."findingId" = @findingId`
	if filter.ResourceID != nil {
		args["resourceId"] = *filter.ResourceID
		where += ` AND l."resourceId" = @resourceId`
	}
	db := s.conn.Reader(pgtx.Replica)
	rows, err := db.Query(ctx, `SELECT l.id, l."findingId", l."resourceId", l."scanId", l.fingerprint, l.rule, l.details,
		l."createdAt", r.name AS "resourceName"
		FROM secret_scanning_finding_locations l JOIN secret_scanning_resources r ON r.id = l."resourceId"`+where+`
		ORDER BY l."createdAt" DESC, l.id DESC OFFSET @offset LIMIT @limit`, args)
	if err != nil {
		return nil, 0, errutil.DatabaseErr("Failed to list Secret Scanning finding locations").WithErrf("finding.ListLocations(%s): %w", findingID, err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[locationRow])
	if err != nil {
		return nil, 0, errutil.DatabaseErr("Failed to list Secret Scanning finding locations").WithErrf("finding.ListLocations(%s) scan: %w", findingID, err)
	}
	var total int
	if err := db.QueryRow(ctx, `SELECT count(*)::int FROM secret_scanning_finding_locations l`+where, args).Scan(&total); err != nil {
		return nil, 0, errutil.DatabaseErr("Failed to count Secret Scanning finding locations").WithErrf("finding.ListLocations(%s) count: %w", findingID, err)
	}
	out := make([]models.Location, len(found))
	for i, r := range found {
		out[i] = models.Location(r)
	}
	return out, total, nil
}
