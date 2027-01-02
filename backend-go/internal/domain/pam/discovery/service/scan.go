package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"golang.org/x/sync/errgroup"

	"github.com/infisical/api/internal/domain/pam/discovery/models"
	"github.com/infisical/api/internal/platform/errutil"
)

const discoveredUpsertConcurrency = 8

// ScanCredential is a decrypted credential account a provider authenticates with.
type ScanCredential struct {
	AccountType       string
	ConnectionDetails map[string]any
	Credentials       map[string]any
}

// ScanRequest is everything a provider needs to scan one source.
type ScanRequest struct {
	ProjectID     string
	GatewayID     uuid.UUID
	Configuration models.Configuration
	Credentials   []ScanCredential
}

// Scanner enumerates the accounts (and, for some types, their dependencies) a source can see. It must stop when
// ctx is done.
type Scanner interface {
	Scan(ctx context.Context, req ScanRequest) (models.ScanResult, error)
}

// ScanJobs queues scans; a source's scan that is already queued is not queued twice.
type ScanJobs interface {
	EnqueueScan(ctx context.Context, sourceID uuid.UUID, trigger models.RunTrigger) error
}

// ScanCredentials decrypts the credential accounts a scan authenticates with; missing accounts are skipped.
type ScanCredentials interface {
	ScanCredentials(ctx context.Context, projectID string, ids []uuid.UUID) ([]ScanCredential, error)
}

// GatewayRouting picks the gateway a scan goes through; nil when no healthy gateway is available.
type GatewayRouting interface {
	ResolveGateway(ctx context.Context, gatewayID, gatewayPoolID *uuid.UUID) (*uuid.UUID, error)
}

// ProjectEncryption encrypts with the project's data key.
type ProjectEncryption interface {
	EncryptForProject(ctx context.Context, projectID string, plain []byte) ([]byte, error)
}

// ScanCaps are the plan's caps on what a scan stores; nil is uncapped.
type ScanCaps struct {
	DiscoveredAccountsPerSource *int
	DependenciesPerAccount      *int
}

type ScanLimits interface {
	ScanCaps(ctx context.Context, projectID string) (ScanCaps, error)
}

// ScanEvent is the PAM_DISCOVERY_SCAN audit event a finished scan records as the platform.
type ScanEvent struct {
	ProjectID       string
	SourceID        uuid.UUID
	DiscoveryType   models.Type
	RunID           uuid.UUID
	Status          models.RunStatus
	TriggeredBy     models.RunTrigger
	DiscoveredCount *int
	NewCount        *int
	ErrorMessage    *string
}

type ScanAudit interface {
	RecordScan(ctx context.Context, event ScanEvent) error
}

// ScanDeps are what scanning needs beyond reading sources.
type ScanDeps struct {
	Scanners    map[models.Type]Scanner
	Jobs        ScanJobs
	Credentials ScanCredentials
	Routing     GatewayRouting
	Encryption  ProjectEncryption
	Limits      ScanLimits
	Audit       ScanAudit
	Now         func() time.Time
}

func (s *Service) now() time.Time {
	if s.deps.Scan.Now != nil {
		return s.deps.Scan.Now()
	}
	return time.Now()
}

func (s *Service) canScan(t models.Type) error {
	if _, ok := s.deps.Scan.Scanners[t]; !ok {
		return errutil.NotImplemented("Scanning %s PAM discovery sources is not supported yet", t)
	}
	return nil
}

// RunScan is the queue job: it scans a source and records the run. A failed scan is recorded on the run, not
// returned, so the job is not retried.
func (s *Service) RunScan(ctx context.Context, sourceID uuid.UUID, trigger models.RunTrigger) error {
	source, err := s.deps.Store.FindSource(ctx, sourceID)
	if err != nil || source == nil {
		return err
	}
	run, err := s.deps.Store.CreateRun(ctx, sourceID, trigger, s.now())
	if err != nil {
		return err
	}
	defer func() {
		if err := s.deps.Store.SetLastRunAt(context.WithoutCancel(ctx), sourceID, s.now()); err != nil {
			s.logger.ErrorContext(ctx, "failed to record PAM discovery scan time", "sourceId", sourceID, "error", err)
		}
	}()

	event := ScanEvent{ProjectID: source.ProjectID(), SourceID: sourceID, DiscoveryType: source.Type(), RunID: run.ID, TriggeredBy: trigger}
	completion, scanErr := s.scan(ctx, source)
	if scanErr != nil {
		s.logger.ErrorContext(ctx, "PAM discovery scan failed", "sourceId", sourceID, "error", scanErr)
		message := scanErrorMessage(scanErr)
		if err := s.deps.Store.FailRun(context.WithoutCancel(ctx), run.ID, message, s.now()); err != nil {
			return err
		}
		event.Status, event.ErrorMessage = models.RunFailed, &message
		return s.deps.Scan.Audit.RecordScan(ctx, event)
	}
	if err := s.deps.Store.CompleteRun(ctx, run.ID, completion); err != nil {
		return err
	}
	event.Status, event.DiscoveredCount, event.NewCount = models.RunCompleted, &completion.DiscoveredCount, &completion.NewCount
	return s.deps.Scan.Audit.RecordScan(ctx, event)
}

func scanErrorMessage(err error) string {
	var appErr *errutil.Error
	if errors.As(err, &appErr) {
		return appErr.Message
	}
	return err.Error()
}

func (s *Service) scan(ctx context.Context, source *models.Source) (models.RunCompletion, error) {
	scanner, ok := s.deps.Scan.Scanners[source.Type()]
	if !ok {
		return models.RunCompletion{}, s.canScan(source.Type())
	}
	configuration := source.Configuration()
	credentials, err := s.deps.Scan.Credentials.ScanCredentials(ctx, source.ProjectID(), configuration.CredentialAccountIDs(source.CredentialAccountID()))
	if err != nil {
		return models.RunCompletion{}, err
	}
	if len(credentials) == 0 {
		return models.RunCompletion{}, errutil.BadRequest("No credential accounts available")
	}
	gatewayID, err := s.deps.Scan.Routing.ResolveGateway(ctx, source.GatewayID(), source.GatewayPoolID())
	if err != nil {
		return models.RunCompletion{}, err
	}
	if gatewayID == nil {
		return models.RunCompletion{}, errutil.BadRequest("No healthy gateway available for this source")
	}

	scanCtx, cancel := context.WithTimeout(ctx, models.MaxScanDuration)
	defer cancel()
	result, err := scanner.Scan(scanCtx, ScanRequest{
		ProjectID: source.ProjectID(), GatewayID: *gatewayID, Configuration: configuration, Credentials: credentials,
	})
	if errors.Is(scanCtx.Err(), context.DeadlineExceeded) && ctx.Err() == nil {
		return models.RunCompletion{}, errutil.BadRequest("Scan exceeded the maximum duration of %d minutes", int(models.MaxScanDuration.Minutes()))
	}
	if err != nil {
		return models.RunCompletion{}, err
	}
	return s.store(ctx, source, result)
}

// store persists a scan's result: rows already stored always refresh; new rows stop at the plan's caps.
func (s *Service) store(ctx context.Context, source *models.Source, result models.ScanResult) (models.RunCompletion, error) {
	caps, err := s.deps.Scan.Limits.ScanCaps(ctx, source.ProjectID())
	if err != nil {
		return models.RunCompletion{}, err
	}
	completion := models.RunCompletion{}
	accounts := result.Accounts
	if caps.DiscoveredAccountsPerSource != nil {
		links, err := s.deps.Store.FingerprintLinks(ctx, source.ID())
		if err != nil {
			return models.RunCompletion{}, err
		}
		var skipped int
		accounts, skipped = models.CapAccounts(result.Accounts, links, *caps.DiscoveredAccountsPerSource)
		completion.SkippedAccountCount = &skipped
	}
	dependencies := result.Dependencies
	if caps.DependenciesPerAccount != nil && len(result.Dependencies) > 0 {
		fingerprints := uniqueFingerprints(result.Dependencies)
		stored, err := s.deps.Store.StoredDependencies(ctx, source.ProjectID(), fingerprints)
		if err != nil {
			return models.RunCompletion{}, err
		}
		links, err := s.deps.Store.FingerprintLinks(ctx, source.ID())
		if err != nil {
			return models.RunCompletion{}, err
		}
		var skipped int
		dependencies, skipped = models.CapDependencies(result.Dependencies, stored, result.ScannedDependencyMachines, links, *caps.DependenciesPerAccount)
		completion.SkippedDependencyCount = &skipped
	}

	newCount, err := s.upsertAccounts(ctx, source, accounts)
	if err != nil {
		return models.RunCompletion{}, err
	}
	completion.DiscoveredCount, completion.NewCount = len(accounts), newCount

	links, err := s.deps.Store.FingerprintLinks(ctx, source.ID())
	if err != nil {
		return models.RunCompletion{}, err
	}
	var staleIDs, goneIDs []uuid.UUID
	for _, l := range models.GoneAccounts(links, accounts, result.ScannedAccountMachines) {
		if l.ImportedAccountID != nil {
			staleIDs = append(staleIDs, l.ID)
		} else {
			goneIDs = append(goneIDs, l.ID)
		}
	}
	if err := s.deps.Store.MarkStale(ctx, staleIDs); err != nil {
		return models.RunCompletion{}, err
	}
	if err := s.deps.Store.DeleteDiscovered(ctx, goneIDs); err != nil {
		return models.RunCompletion{}, err
	}

	if len(result.ScannedDependencyMachines) > 0 {
		total, fresh, err := s.storeDependencies(ctx, source, dependencies, result.ScannedDependencyMachines)
		if err != nil {
			return models.RunCompletion{}, err
		}
		completion.DependencyCount, completion.NewDependencyCount = &total, &fresh
	}
	if len(result.MachineErrors) > 0 {
		completion.MachineErrors = models.BoundMachineErrors(result.MachineErrors)
	}
	completion.CompletedAt = s.now()
	return completion, nil
}

func uniqueFingerprints(deps []models.DiscoveredDependency) []string {
	seen := map[string]bool{}
	var out []string
	for _, d := range deps {
		if !seen[d.Fingerprint] {
			seen[d.Fingerprint] = true
			out = append(out, d.Fingerprint)
		}
	}
	return out
}

func (s *Service) upsertAccounts(ctx context.Context, source *models.Source, accounts []models.DiscoveredAccount) (int, error) {
	isNew := make([]bool, len(accounts))
	seenAt := s.now()
	group, groupCtx := errgroup.WithContext(ctx)
	group.SetLimit(discoveredUpsertConcurrency)
	for i, account := range accounts {
		group.Go(func() error {
			details, err := json.Marshal(account.Details)
			if err != nil {
				return fmt.Errorf("encode discovered account details: %w", err)
			}
			encrypted, err := s.deps.Scan.Encryption.EncryptForProject(groupCtx, source.ProjectID(), details)
			if err != nil {
				return err
			}
			inserted, err := s.deps.Store.UpsertDiscovered(groupCtx, source.ID(), models.SealedAccount{
				AccountType: account.AccountType, Name: account.Name, Fingerprint: account.Fingerprint, EncryptedDetails: encrypted,
			}, seenAt)
			isNew[i] = inserted
			return err
		})
	}
	if err := group.Wait(); err != nil {
		return 0, err
	}
	count := 0
	for _, inserted := range isNew {
		if inserted {
			count++
		}
	}
	return count, nil
}

// storeDependencies anchors each dependency to its run-as account by fingerprint, skipping run-as values this
// source never discovered, then prunes what the re-checked machines no longer report.
func (s *Service) storeDependencies(ctx context.Context, source *models.Source, deps []models.DiscoveredDependency, scannedMachines []string) (total, fresh int, err error) {
	links, err := s.deps.Store.FingerprintLinks(ctx, source.ID())
	if err != nil {
		return 0, 0, err
	}
	byFingerprint := make(map[string]models.FingerprintLink, len(links))
	scope := models.DependencyPruneScope{ProjectID: source.ProjectID(), ScannedMachines: scannedMachines}
	for _, l := range links {
		byFingerprint[l.Fingerprint] = l
		scope.DiscoveredAccountIDs = append(scope.DiscoveredAccountIDs, l.ID)
		if l.ImportedAccountID != nil {
			scope.AccountIDs = append(scope.AccountIDs, *l.ImportedAccountID)
		}
	}

	type upserted struct {
		id    uuid.UUID
		isNew bool
		ok    bool
	}
	results := make([]upserted, len(deps))
	group, groupCtx := errgroup.WithContext(ctx)
	group.SetLimit(discoveredUpsertConcurrency)
	for i, dep := range deps {
		link, ok := byFingerprint[dep.Fingerprint]
		if !ok {
			continue
		}
		upsert := models.DependencyUpsert{ProjectID: source.ProjectID(), Dependency: dep, AccountID: link.ImportedAccountID}
		if link.ImportedAccountID == nil {
			id := link.ID
			upsert.DiscoveredAccountID = &id
		}
		group.Go(func() error {
			id, isNew, err := s.deps.Store.UpsertDependency(groupCtx, upsert)
			results[i] = upserted{id: id, isNew: isNew, ok: err == nil}
			return err
		})
	}
	if err := group.Wait(); err != nil {
		return 0, 0, err
	}
	for _, r := range results {
		if !r.ok {
			continue
		}
		total++
		if r.isNew {
			fresh++
		}
		scope.KeepIDs = append(scope.KeepIDs, r.id)
	}
	if err := s.deps.Store.DeleteStaleDependencies(ctx, scope); err != nil {
		return 0, 0, err
	}
	return total, fresh, nil
}

// RunScheduledScans queues a scan for every scheduled source whose window has passed.
func (s *Service) RunScheduledScans(ctx context.Context) error {
	sources, err := s.deps.Store.ScheduledSources(ctx)
	if err != nil {
		return err
	}
	now := s.now()
	group, groupCtx := errgroup.WithContext(ctx)
	for _, source := range sources {
		if !source.IsDue(now) {
			continue
		}
		group.Go(func() error { return s.deps.Scan.Jobs.EnqueueScan(groupCtx, source.ID(), models.TriggerSchedule) })
	}
	return group.Wait()
}
