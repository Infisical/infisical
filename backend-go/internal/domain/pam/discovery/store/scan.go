package store

import (
	"context"
	"encoding/json"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/pam/discovery/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func (s *postgres) ScheduledSources(ctx context.Context) ([]*models.Source, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx,
		`SELECT `+sourceColumns+` FROM pam_discovery_sources WHERE schedule IN ('daily', 'weekly')`)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list scheduled discovery sources").WithErrf("ScheduledSources: %w", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[sourceRow])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list scheduled discovery sources").WithErrf("ScheduledSources: %w", err)
	}
	sources := make([]*models.Source, 0, len(found))
	for i := range found {
		sources = append(sources, found[i].model())
	}
	return sources, nil
}

func (s *postgres) CreateRun(ctx context.Context, sourceID uuid.UUID, trigger models.RunTrigger, startedAt time.Time) (models.Run, error) {
	rows, err := s.conn.Writer().Query(ctx, `INSERT INTO pam_discovery_source_runs ("discoverySourceId", status, "triggeredBy", "startedAt")
		VALUES (@sourceId, @status, @trigger, @startedAt) RETURNING *`,
		pgx.NamedArgs{"sourceId": sourceID, "status": string(models.RunRunning), "trigger": string(trigger), "startedAt": startedAt})
	if err != nil {
		return models.Run{}, errutil.DatabaseErr("Failed to create discovery run").WithErrf("CreateRun(source=%s): %w", sourceID, err)
	}
	run, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[runRow])
	if err != nil {
		return models.Run{}, errutil.DatabaseErr("Failed to create discovery run").WithErrf("CreateRun(source=%s): %w", sourceID, err)
	}
	return run.model(), nil
}

func (s *postgres) CompleteRun(ctx context.Context, runID uuid.UUID, c models.RunCompletion) error {
	var machineErrors []byte
	if len(c.MachineErrors) > 0 {
		encoded, err := json.Marshal(c.MachineErrors)
		if err != nil {
			return errutil.DatabaseErr("Failed to update discovery run").WithErrf("CompleteRun(run=%s): %w", runID, err)
		}
		machineErrors = encoded
	}
	_, err := s.conn.Writer().Exec(ctx, `UPDATE pam_discovery_source_runs SET status = @status, "discoveredCount" = @discovered,
		"newCount" = @new, "dependencyCount" = @dependencies, "newDependencyCount" = @newDependencies,
		"skippedAccountCount" = @skippedAccounts, "skippedDependencyCount" = @skippedDependencies,
		"machineErrors" = @machineErrors, "completedAt" = @completedAt, "updatedAt" = now() WHERE id = @id`,
		pgx.NamedArgs{
			"id": runID, "status": string(models.RunCompleted), "discovered": c.DiscoveredCount, "new": c.NewCount,
			"dependencies": c.DependencyCount, "newDependencies": c.NewDependencyCount, "skippedAccounts": c.SkippedAccountCount,
			"skippedDependencies": c.SkippedDependencyCount, "machineErrors": machineErrors, "completedAt": c.CompletedAt,
		})
	if err != nil {
		return errutil.DatabaseErr("Failed to update discovery run").WithErrf("CompleteRun(run=%s): %w", runID, err)
	}
	return nil
}

func (s *postgres) FailRun(ctx context.Context, runID uuid.UUID, message string, completedAt time.Time) error {
	_, err := s.conn.Writer().Exec(ctx, `UPDATE pam_discovery_source_runs SET status = @status, "errorMessage" = @message,
		"completedAt" = @completedAt, "updatedAt" = now() WHERE id = @id`,
		pgx.NamedArgs{"id": runID, "status": string(models.RunFailed), "message": message, "completedAt": completedAt})
	if err != nil {
		return errutil.DatabaseErr("Failed to update discovery run").WithErrf("FailRun(run=%s): %w", runID, err)
	}
	return nil
}

func (s *postgres) SetLastRunAt(ctx context.Context, sourceID uuid.UUID, at time.Time) error {
	_, err := s.conn.Writer().Exec(ctx, `UPDATE pam_discovery_sources SET "lastRunAt" = @at, "updatedAt" = now() WHERE id = @id`,
		pgx.NamedArgs{"id": sourceID, "at": at})
	if err != nil {
		return errutil.DatabaseErr("Failed to update discovery source").WithErrf("SetLastRunAt(source=%s): %w", sourceID, err)
	}
	return nil
}

type linkRow struct {
	ID                uuid.UUID  `db:"id"`
	Fingerprint       string     `db:"fingerprint"`
	ImportedAccountID *uuid.UUID `db:"importedAccountId"`
	AccountType       string     `db:"accountType"`
}

func (s *postgres) FingerprintLinks(ctx context.Context, sourceID uuid.UUID) ([]models.FingerprintLink, error) {
	// Primary: the scan prunes by these links, and a lagging replica would miss rows it just wrote.
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx, `SELECT id, fingerprint, "importedAccountId", "accountType"
		FROM pam_discovered_accounts WHERE "discoverySourceId" = @sourceId`, pgx.NamedArgs{"sourceId": sourceID})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list discovered accounts").WithErrf("FingerprintLinks(source=%s): %w", sourceID, err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[linkRow])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list discovered accounts").WithErrf("FingerprintLinks(source=%s): %w", sourceID, err)
	}
	links := make([]models.FingerprintLink, 0, len(found))
	for _, r := range found {
		links = append(links, models.FingerprintLink{ID: r.ID, Fingerprint: r.Fingerprint, ImportedAccountID: r.ImportedAccountID, AccountType: r.AccountType})
	}
	return links, nil
}

func (s *postgres) UpsertDiscovered(ctx context.Context, sourceID uuid.UUID, a models.SealedAccount, seenAt time.Time) (bool, error) {
	var inserted bool
	err := s.conn.Writer().QueryRow(ctx, `INSERT INTO pam_discovered_accounts
			("discoverySourceId", fingerprint, "accountType", name, "encryptedDetails", "lastDiscoveredAt", "isStale")
		VALUES (@sourceId, @fingerprint, @accountType, @name, @details, @seenAt, false)
		ON CONFLICT ("discoverySourceId", fingerprint) DO UPDATE SET
			"accountType" = CASE WHEN pam_discovered_accounts."importedAccountId" IS NULL THEN EXCLUDED."accountType" ELSE pam_discovered_accounts."accountType" END,
			name = CASE WHEN pam_discovered_accounts."importedAccountId" IS NULL THEN EXCLUDED.name ELSE pam_discovered_accounts.name END,
			"encryptedDetails" = CASE WHEN pam_discovered_accounts."importedAccountId" IS NULL THEN EXCLUDED."encryptedDetails" ELSE pam_discovered_accounts."encryptedDetails" END,
			"lastDiscoveredAt" = EXCLUDED."lastDiscoveredAt", "isStale" = false, "updatedAt" = now()
		RETURNING (xmax = 0)`,
		pgx.NamedArgs{"sourceId": sourceID, "fingerprint": a.Fingerprint, "accountType": a.AccountType, "name": a.Name,
			"details": a.EncryptedDetails, "seenAt": seenAt}).Scan(&inserted)
	if err != nil {
		return false, errutil.DatabaseErr("Failed to store discovered account").WithErrf("UpsertDiscovered(source=%s): %w", sourceID, err)
	}
	return inserted, nil
}

func (s *postgres) MarkStale(ctx context.Context, ids []uuid.UUID) error {
	if len(ids) == 0 {
		return nil
	}
	_, err := s.conn.Writer().Exec(ctx, `UPDATE pam_discovered_accounts SET "isStale" = true, "updatedAt" = now() WHERE id = ANY(@ids)`,
		pgx.NamedArgs{"ids": ids})
	if err != nil {
		return errutil.DatabaseErr("Failed to update discovered accounts").WithErrf("MarkStale: %w", err)
	}
	return nil
}

func (s *postgres) DeleteDiscovered(ctx context.Context, ids []uuid.UUID) error {
	if len(ids) == 0 {
		return nil
	}
	_, err := s.conn.Writer().Exec(ctx, `DELETE FROM pam_discovered_accounts WHERE id = ANY(@ids)`, pgx.NamedArgs{"ids": ids})
	if err != nil {
		return errutil.DatabaseErr("Failed to delete discovered accounts").WithErrf("DeleteDiscovered: %w", err)
	}
	return nil
}

type storedDependencyRow struct {
	ID                  uuid.UUID  `db:"id"`
	Fingerprint         string     `db:"fingerprint"`
	Machine             string     `db:"machine"`
	Type                string     `db:"type"`
	Name                string     `db:"name"`
	AccountID           *uuid.UUID `db:"accountId"`
	DiscoveredAccountID *uuid.UUID `db:"discoveredAccountId"`
}

func (s *postgres) StoredDependencies(ctx context.Context, projectID string, fingerprints []string) ([]models.StoredDependency, error) {
	// Primary: a lagging replica would hide a saved dependency that the scan's prune then deletes.
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx, `SELECT id, fingerprint, machine, type, name, "accountId", "discoveredAccountId"
		FROM pam_account_dependencies WHERE "projectId" = @projectId AND fingerprint = ANY(@fingerprints)`,
		pgx.NamedArgs{"projectId": projectID, "fingerprints": fingerprints})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list account dependencies").WithErrf("StoredDependencies(project=%s): %w", projectID, err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[storedDependencyRow])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list account dependencies").WithErrf("StoredDependencies(project=%s): %w", projectID, err)
	}
	deps := make([]models.StoredDependency, 0, len(found))
	for _, r := range found {
		deps = append(deps, models.StoredDependency(r))
	}
	return deps, nil
}

func (s *postgres) UpsertDependency(ctx context.Context, d models.DependencyUpsert) (uuid.UUID, bool, error) {
	data, err := json.Marshal(d.Dependency.Data)
	if err != nil {
		return uuid.Nil, false, errutil.DatabaseErr("Failed to store account dependency").WithErrf("UpsertDependency: %w", err)
	}
	var (
		id       uuid.UUID
		inserted bool
	)
	err = s.conn.Writer().QueryRow(ctx, `INSERT INTO pam_account_dependencies
			("projectId", fingerprint, machine, type, name, data, "accountId", "discoveredAccountId")
		VALUES (@projectId, @fingerprint, @machine, @type, @name, @data, @accountId, @discoveredAccountId)
		ON CONFLICT ("projectId", fingerprint, machine, type, name) DO UPDATE SET
			data = EXCLUDED.data,
			"accountId" = COALESCE(pam_account_dependencies."accountId", EXCLUDED."accountId"),
			"discoveredAccountId" = CASE WHEN pam_account_dependencies."accountId" IS NOT NULL THEN NULL ELSE EXCLUDED."discoveredAccountId" END,
			"updatedAt" = now()
		RETURNING id, (xmax = 0)`,
		pgx.NamedArgs{"projectId": d.ProjectID, "fingerprint": d.Dependency.Fingerprint, "machine": d.Dependency.Machine,
			"type": d.Dependency.Type, "name": d.Dependency.Name, "data": data, "accountId": d.AccountID,
			"discoveredAccountId": d.DiscoveredAccountID}).Scan(&id, &inserted)
	if err != nil {
		return uuid.Nil, false, errutil.DatabaseErr("Failed to store account dependency").WithErrf("UpsertDependency: %w", err)
	}
	return id, inserted, nil
}

func (s *postgres) DeleteStaleDependencies(ctx context.Context, scope models.DependencyPruneScope) error {
	if scope.IsEmpty() {
		return nil
	}
	accountIDs, discoveredIDs, keepIDs := scope.AccountIDs, scope.DiscoveredAccountIDs, scope.KeepIDs
	if accountIDs == nil {
		accountIDs = []uuid.UUID{}
	}
	if discoveredIDs == nil {
		discoveredIDs = []uuid.UUID{}
	}
	if keepIDs == nil {
		keepIDs = []uuid.UUID{}
	}
	_, err := s.conn.Writer().Exec(ctx, `DELETE FROM pam_account_dependencies
		WHERE "projectId" = @projectId AND machine = ANY(@machines)
			AND ("accountId" = ANY(@accountIds) OR "discoveredAccountId" = ANY(@discoveredIds))
			AND NOT (id = ANY(@keepIds))`,
		pgx.NamedArgs{"projectId": scope.ProjectID, "machines": scope.ScannedMachines, "accountIds": accountIDs,
			"discoveredIds": discoveredIDs, "keepIds": keepIDs})
	if err != nil {
		return errutil.DatabaseErr("Failed to prune account dependencies").WithErrf("DeleteStaleDependencies(project=%s): %w", scope.ProjectID, err)
	}
	return nil
}

type accountDependencyRow struct {
	ID                           uuid.UUID       `db:"id"`
	Type                         string          `db:"type"`
	Name                         string          `db:"name"`
	Machine                      string          `db:"machine"`
	Data                         json.RawMessage `db:"data"`
	RotationStatus               *string         `db:"rotationStatus"`
	LastRotatedAt                *time.Time      `db:"lastRotatedAt"`
	EncryptedLastRotationMessage []byte          `db:"encryptedLastRotationMessage"`
}

func (s *postgres) AccountDependencies(ctx context.Context, accountID uuid.UUID) ([]models.AccountDependency, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT id, type, name, machine, data, "rotationStatus", "lastRotatedAt",
		"encryptedLastRotationMessage" FROM pam_account_dependencies WHERE "accountId" = @accountId ORDER BY machine ASC, name ASC`,
		pgx.NamedArgs{"accountId": accountID})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list account dependencies").WithErrf("AccountDependencies(account=%s): %w", accountID, err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[accountDependencyRow])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list account dependencies").WithErrf("AccountDependencies(account=%s): %w", accountID, err)
	}
	deps := make([]models.AccountDependency, 0, len(found))
	for _, r := range found {
		deps = append(deps, models.AccountDependency(r))
	}
	return deps, nil
}
