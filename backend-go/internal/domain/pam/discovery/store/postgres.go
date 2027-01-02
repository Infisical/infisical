package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/infisical/api/internal/domain/pam/discovery/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/pg/sqlfilter"
)

type postgres struct {
	conn pgtx.Conn
}

// NewPostgres returns the Store backed by the pam_discovery_* tables.
func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const sourceColumns = `id, "projectId", name, "discoveryType", "gatewayId", "gatewayPoolId", "credentialAccountId",
	"discoveryConfiguration", schedule, "lastRunAt", "createdAt", "updatedAt"`

type sourceRow struct {
	ID                     uuid.UUID       `db:"id"`
	ProjectID              string          `db:"projectId"`
	Name                   string          `db:"name"`
	DiscoveryType          string          `db:"discoveryType"`
	GatewayID              *uuid.UUID      `db:"gatewayId"`
	GatewayPoolID          *uuid.UUID      `db:"gatewayPoolId"`
	CredentialAccountID    uuid.UUID       `db:"credentialAccountId"`
	DiscoveryConfiguration json.RawMessage `db:"discoveryConfiguration"`
	Schedule               string          `db:"schedule"`
	LastRunAt              *time.Time      `db:"lastRunAt"`
	CreatedAt              time.Time       `db:"createdAt"`
	UpdatedAt              time.Time       `db:"updatedAt"`
}

func (r *sourceRow) model() *models.Source {
	return models.RestoreSource(models.SourceRecord{
		ID: r.ID, ProjectID: r.ProjectID, Name: r.Name, DiscoveryType: models.Type(r.DiscoveryType),
		GatewayID: r.GatewayID, GatewayPoolID: r.GatewayPoolID, CredentialAccountID: r.CredentialAccountID,
		DiscoveryConfiguration: r.DiscoveryConfiguration, Schedule: models.Schedule(r.Schedule),
		LastRunAt: r.LastRunAt, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
	})
}

func oneSource(rows pgx.Rows, queryErr error, op string) (*models.Source, error) {
	if queryErr != nil {
		return nil, errutil.DatabaseErr("Failed to query discovery sources").WithErrf("%s: %w", op, queryErr)
	}
	r, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[sourceRow])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to query discovery sources").WithErrf("%s: %w", op, err)
	}
	return r.model(), nil
}

func (s *postgres) FindSource(ctx context.Context, id uuid.UUID) (*models.Source, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx,
		`SELECT `+sourceColumns+` FROM pam_discovery_sources WHERE id = @id`, pgx.NamedArgs{"id": id})
	return oneSource(rows, err, "discovery.FindSource")
}

func (s *postgres) ListSources(ctx context.Context, projectID, search string) ([]*models.Source, error) {
	query := `SELECT ` + sourceColumns + ` FROM pam_discovery_sources WHERE "projectId" = @projectId`
	args := pgx.NamedArgs{"projectId": projectID}
	if search != "" {
		query += ` AND name ILIKE @search`
		args["search"] = "%" + sqlfilter.EscapeLike(search) + "%"
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, query+` ORDER BY name ASC`, args)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list discovery sources").WithErrf("discovery.ListSources: %w", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[sourceRow])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list discovery sources").WithErrf("discovery.ListSources: %w", err)
	}
	sources := make([]*models.Source, 0, len(found))
	for i := range found {
		sources = append(sources, found[i].model())
	}
	return sources, nil
}

func (s *postgres) DeleteSource(ctx context.Context, id uuid.UUID) (*models.Source, error) {
	rows, err := s.conn.Writer().Query(ctx,
		`DELETE FROM pam_discovery_sources WHERE id = @id RETURNING `+sourceColumns, pgx.NamedArgs{"id": id})
	return oneSource(rows, err, "discovery.DeleteSource")
}

const runColumns = `id, "discoverySourceId", status, "triggeredBy", "discoveredCount", "newCount", "errorMessage",
	"machineErrors", "startedAt", "completedAt", "createdAt", "updatedAt", "dependencyCount", "newDependencyCount",
	"skippedAccountCount", "skippedDependencyCount"`

type runRow struct {
	ID                     uuid.UUID       `db:"id"`
	DiscoverySourceID      uuid.UUID       `db:"discoverySourceId"`
	Status                 string          `db:"status"`
	TriggeredBy            string          `db:"triggeredBy"`
	DiscoveredCount        int             `db:"discoveredCount"`
	NewCount               int             `db:"newCount"`
	ErrorMessage           *string         `db:"errorMessage"`
	MachineErrors          json.RawMessage `db:"machineErrors"`
	StartedAt              *time.Time      `db:"startedAt"`
	CompletedAt            *time.Time      `db:"completedAt"`
	CreatedAt              time.Time       `db:"createdAt"`
	UpdatedAt              time.Time       `db:"updatedAt"`
	DependencyCount        *int            `db:"dependencyCount"`
	NewDependencyCount     *int            `db:"newDependencyCount"`
	SkippedAccountCount    *int            `db:"skippedAccountCount"`
	SkippedDependencyCount *int            `db:"skippedDependencyCount"`
}

func (r runRow) model() models.Run {
	return models.Run{
		ID: r.ID, DiscoverySourceID: r.DiscoverySourceID, Status: models.RunStatus(r.Status),
		TriggeredBy: models.RunTrigger(r.TriggeredBy), DiscoveredCount: r.DiscoveredCount, NewCount: r.NewCount,
		ErrorMessage: r.ErrorMessage, MachineErrors: r.MachineErrors, StartedAt: r.StartedAt, CompletedAt: r.CompletedAt,
		CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt, DependencyCount: r.DependencyCount,
		NewDependencyCount: r.NewDependencyCount, SkippedAccountCount: r.SkippedAccountCount,
		SkippedDependencyCount: r.SkippedDependencyCount,
	}
}

func (s *postgres) queryRuns(ctx context.Context, op, query string, args pgx.NamedArgs) ([]models.Run, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, query, args)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list discovery runs").WithErrf("%s: %w", op, err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[runRow])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list discovery runs").WithErrf("%s: %w", op, err)
	}
	runs := make([]models.Run, 0, len(found))
	for _, r := range found {
		runs = append(runs, r.model())
	}
	return runs, nil
}

func (s *postgres) LatestRuns(ctx context.Context, sourceIDs []uuid.UUID) (map[uuid.UUID]models.Run, error) {
	latest := map[uuid.UUID]models.Run{}
	if len(sourceIDs) == 0 {
		return latest, nil
	}
	runs, err := s.queryRuns(ctx, "discovery.LatestRuns", `
		SELECT DISTINCT ON ("discoverySourceId") `+runColumns+`
		FROM pam_discovery_source_runs WHERE "discoverySourceId" = ANY(@ids)
		ORDER BY "discoverySourceId", "createdAt" DESC, id DESC`, pgx.NamedArgs{"ids": sourceIDs})
	if err != nil {
		return nil, err
	}
	for _, r := range runs {
		latest[r.DiscoverySourceID] = r
	}
	return latest, nil
}

func (s *postgres) ListRuns(ctx context.Context, sourceID uuid.UUID, offset, limit int) ([]models.Run, error) {
	return s.queryRuns(ctx, "discovery.ListRuns", `
		SELECT `+runColumns+` FROM pam_discovery_source_runs WHERE "discoverySourceId" = @sourceId
		ORDER BY "createdAt" DESC, id DESC OFFSET @offset LIMIT @limit`,
		pgx.NamedArgs{"sourceId": sourceID, "offset": offset, "limit": limit})
}

func (s *postgres) HasRunningRun(ctx context.Context, sourceID uuid.UUID) (bool, error) {
	var running bool
	// guards enqueuing a scan, so it must see a run another request has just started
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `
		SELECT EXISTS (SELECT 1 FROM pam_discovery_source_runs WHERE "discoverySourceId" = @sourceId AND status = @status)`,
		pgx.NamedArgs{"sourceId": sourceID, "status": models.RunRunning}).Scan(&running)
	if err != nil {
		return false, errutil.DatabaseErr("Failed to query discovery runs").WithErrf("discovery.HasRunningRun: %w", err)
	}
	return running, nil
}

func pageArgs(args pgx.NamedArgs, page models.Page) string {
	clause := ""
	if page.Limit > 0 {
		clause += ` LIMIT @limit`
		args["limit"] = page.Limit
	}
	if page.Offset > 0 {
		clause += ` OFFSET @offset`
		args["offset"] = page.Offset
	}
	return clause
}

func (s *postgres) count(ctx context.Context, op, query string, args pgx.NamedArgs) (int, error) {
	var total int
	if err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, query, args).Scan(&total); err != nil {
		return 0, errutil.DatabaseErr("Failed to count discovered accounts").WithErrf("%s: %w", op, err)
	}
	return total, nil
}

type stagedRow struct {
	ID          uuid.UUID `db:"id"`
	AccountType string    `db:"accountType"`
	Name        string    `db:"name"`
	Fingerprint string    `db:"fingerprint"`
	CreatedAt   time.Time `db:"createdAt"`
}

func (s *postgres) ListStaged(ctx context.Context, sourceID uuid.UUID, page models.Page) ([]models.StagedAccount, int, error) {
	where := ` FROM pam_discovered_accounts WHERE "discoverySourceId" = @sourceId AND "importedAccountId" IS NULL AND "isStale" = false`
	args := pgx.NamedArgs{"sourceId": sourceID}
	if page.Search != "" {
		where += ` AND name ILIKE @search`
		args["search"] = "%" + sqlfilter.EscapeLike(page.Search) + "%"
	}
	total, err := s.count(ctx, "discovery.ListStaged", `SELECT count(id)`+where, args)
	if err != nil {
		return nil, 0, err
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx,
		`SELECT id, "accountType", name, fingerprint, "createdAt"`+where+` ORDER BY name ASC, id ASC`+pageArgs(args, page), args)
	if err != nil {
		return nil, 0, errutil.DatabaseErr("Failed to list discovered accounts").WithErrf("discovery.ListStaged: %w", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[stagedRow])
	if err != nil {
		return nil, 0, errutil.DatabaseErr("Failed to list discovered accounts").WithErrf("discovery.ListStaged: %w", err)
	}
	accounts := make([]models.StagedAccount, 0, len(found))
	for _, r := range found {
		accounts = append(accounts, models.StagedAccount(r))
	}
	return accounts, total, nil
}

type staleRow struct {
	ID               uuid.UUID  `db:"id"`
	AccountID        uuid.UUID  `db:"importedAccountId"`
	AccountName      string     `db:"accountName"`
	FolderID         *uuid.UUID `db:"folderId"`
	FolderName       *string    `db:"folderName"`
	AccountType      string     `db:"accountType"`
	LastDiscoveredAt *time.Time `db:"lastDiscoveredAt"`
}

func (s *postgres) ListStale(ctx context.Context, sourceID uuid.UUID, page models.Page) ([]models.StaleAccount, int, error) {
	where := ` FROM pam_discovered_accounts d
		JOIN pam_accounts a ON d."importedAccountId" = a.id
		LEFT JOIN pam_folders f ON a."folderId" = f.id
		WHERE d."discoverySourceId" = @sourceId AND d."isStale" = true AND d."importedAccountId" IS NOT NULL`
	args := pgx.NamedArgs{"sourceId": sourceID}
	if page.Search != "" {
		where += ` AND a.name ILIKE @search`
		args["search"] = "%" + sqlfilter.EscapeLike(page.Search) + "%"
	}
	total, err := s.count(ctx, "discovery.ListStale", `SELECT count(d.id)`+where, args)
	if err != nil {
		return nil, 0, err
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT d.id, d."importedAccountId", a.name AS "accountName", a."folderId", f.name AS "folderName",
			d."accountType", d."lastDiscoveredAt"`+where+` ORDER BY a.name ASC, d.id ASC`+pageArgs(args, page), args)
	if err != nil {
		return nil, 0, errutil.DatabaseErr("Failed to list stale accounts").WithErrf("discovery.ListStale: %w", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[staleRow])
	if err != nil {
		return nil, 0, errutil.DatabaseErr("Failed to list stale accounts").WithErrf("discovery.ListStale: %w", err)
	}
	accounts := make([]models.StaleAccount, 0, len(found))
	for _, r := range found {
		accounts = append(accounts, models.StaleAccount(r))
	}
	return accounts, total, nil
}

type dependencyRow struct {
	ID                  uuid.UUID `db:"id"`
	DiscoveredAccountID uuid.UUID `db:"discoveredAccountId"`
	Type                string    `db:"type"`
	Name                string    `db:"name"`
	Machine             string    `db:"machine"`
}

func (s *postgres) DependenciesOf(ctx context.Context, discoveredAccountIDs []uuid.UUID) ([]models.Dependency, error) {
	if len(discoveredAccountIDs) == 0 {
		return nil, nil
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT id, "discoveredAccountId", type, name, machine FROM pam_account_dependencies
		WHERE "discoveredAccountId" = ANY(@ids) ORDER BY "createdAt" ASC, id ASC`, pgx.NamedArgs{"ids": discoveredAccountIDs})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list account dependencies").WithErrf("discovery.DependenciesOf: %w", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[dependencyRow])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list account dependencies").WithErrf("discovery.DependenciesOf: %w", err)
	}
	deps := make([]models.Dependency, 0, len(found))
	for _, r := range found {
		deps = append(deps, models.Dependency(r))
	}
	return deps, nil
}

// writeSource runs an INSERT or UPDATE returning the source; pgx reports constraint violations while rows are read.
func writeSource(rows pgx.Rows, queryErr error, op string) (*models.Source, error) {
	err := queryErr
	var src *models.Source
	if err == nil {
		var r sourceRow
		r, err = pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[sourceRow])
		if err == nil {
			src = r.model()
		}
	}
	var pgErr *pgconn.PgError
	switch {
	case err == nil:
		return src, nil
	case errors.Is(err, pgx.ErrNoRows):
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	case errors.As(err, &pgErr) && pgErr.Code == "23505":
		return nil, ErrDuplicateName
	case errors.As(err, &pgErr) && pgErr.Code == "23503":
		return nil, ErrMissingReference
	}
	return nil, errutil.DatabaseErr("Failed to save discovery source").WithErrf("%s: %w", op, err)
}

func (s *postgres) CreateSource(ctx context.Context, src *models.Source) (*models.Source, error) {
	r := src.Record()
	rows, err := s.conn.Writer().Query(ctx, `
		INSERT INTO pam_discovery_sources
			(id, "projectId", name, "discoveryType", "gatewayId", "gatewayPoolId", "credentialAccountId", "discoveryConfiguration", schedule)
		VALUES (@id, @projectId, @name, @discoveryType, @gatewayId, @gatewayPoolId, @credentialAccountId, @configuration, @schedule)
		RETURNING `+sourceColumns, pgx.NamedArgs{
		"id": r.ID, "projectId": r.ProjectID, "name": r.Name, "discoveryType": string(r.DiscoveryType),
		"gatewayId": r.GatewayID, "gatewayPoolId": r.GatewayPoolID, "credentialAccountId": r.CredentialAccountID,
		"configuration": []byte(r.DiscoveryConfiguration), "schedule": string(r.Schedule),
	})
	return writeSource(rows, err, "discovery.CreateSource")
}

func (s *postgres) UpdateSource(ctx context.Context, src *models.Source) (*models.Source, error) {
	r := src.Record()
	rows, err := s.conn.Writer().Query(ctx, `
		UPDATE pam_discovery_sources SET name = @name, "gatewayId" = @gatewayId, "gatewayPoolId" = @gatewayPoolId,
			"credentialAccountId" = @credentialAccountId, "discoveryConfiguration" = @configuration, schedule = @schedule,
			"updatedAt" = NOW()
		WHERE id = @id
		RETURNING `+sourceColumns, pgx.NamedArgs{
		"id": r.ID, "name": r.Name, "gatewayId": r.GatewayID, "gatewayPoolId": r.GatewayPoolID,
		"credentialAccountId": r.CredentialAccountID, "configuration": []byte(r.DiscoveryConfiguration),
		"schedule": string(r.Schedule),
	})
	return writeSource(rows, err, "discovery.UpdateSource")
}
