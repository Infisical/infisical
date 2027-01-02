package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/provider"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/queue"
)

const (
	lockFailureMessage   = "Failed to run job. This typically happens when a sync is already in progress. Please try again."
	missingSourceMessage = "Invalid Secret Sync source configuration: folder no longer exists. Please update source environment and secret path."
	// lockRequeueLimit is how often a sync job that finds its sync busy is put back before it fails.
	lockRequeueLimit     = 120
	maxSyncMessageLength = 1024
)

var jobKinds = map[string]models.JobKind{
	queue.JobSecretSyncSyncSecrets:   models.JobSync,
	queue.JobSecretSyncImportSecrets: models.JobImport,
	queue.JobSecretSyncRemoveSecrets: models.JobRemove,
}

// SyncLocks keeps two jobs of one sync from running at once, across every worker.
type SyncLocks interface {
	Acquire(ctx context.Context, syncID uuid.UUID) (release func(context.Context) error, err error)
}

// ConnectionSlots caps how many sync jobs run against one app connection at a time.
type ConnectionSlots interface {
	TryAdmit(ctx context.Context, connectionID uuid.UUID) (bool, error)
	Release(ctx context.Context, connectionID uuid.UUID) error
}

// Credentials reveals an app connection's stored credentials for a destination to use.
type Credentials interface {
	Reveal(ctx context.Context, connectionID uuid.UUID) (provider.Connection, error)
}

// SecretSource reads the secrets a sync sends.
type SecretSource interface {
	// Secrets returns the shared secrets of each folder, values decrypted and references expanded.
	// With includeImports, the secrets each folder imports follow its own.
	Secrets(ctx context.Context, projectID, environment string, folders []models.Folder, includeImports bool) ([]SourceSecret, error)
}

// ImportedSecret is a secret read from a destination, to be written to the sync's source folder.
type ImportedSecret struct {
	Key                   string
	Value                 string
	Comment               string
	SkipMultilineEncoding *bool
}

// SecretWriter writes imported secrets into a folder.
type SecretWriter interface {
	CreateMany(ctx context.Context, projectID, environment, secretPath string, secrets []ImportedSecret) error
	UpdateMany(ctx context.Context, projectID, environment, secretPath string, secrets []ImportedSecret) error
}

// FailureNotices tells a sync's recipients that one of its jobs failed.
type FailureNotices interface {
	QueueFailureNotifications(ctx context.Context, sync *models.SecretSync, kind models.JobKind) error
}

type AuditLog interface {
	RecordOrFail(ctx context.Context, actor *auth.Identity, in *auditlog.RecordInput) error
}

type jobPayload struct {
	SyncID                   uuid.UUID             `json:"syncId"`
	FailedToAcquireLockCount int                   `json:"failedToAcquireLockCount"`
	ImportBehavior           models.ImportBehavior `json:"importBehavior"`
	DeleteSyncOnComplete     bool                  `json:"deleteSyncOnComplete"`
}

// HandleJob runs a queued sync, import or remove job. A job for a sync that no longer exists is
// dropped. An error returned here makes the queue retry the job while it has attempts left.
func (s *Service) HandleJob(ctx context.Context, job *queue.Job) error {
	if job.Name == queue.JobSecretSyncSendActionFailedNotifications {
		// TODO(port): secret-sync-core: send the failure emails and in-app notifications.
		return errutil.NotImplemented("Secret sync failure notifications are not implemented yet")
	}
	kind, ok := jobKinds[job.Name]
	if !ok {
		return fmt.Errorf("secretsync.HandleJob: unknown job %q", job.Name)
	}
	var p jobPayload
	if err := job.Decode(&p); err != nil {
		return fmt.Errorf("secretsync.HandleJob(job=%s): %w", job.ID, err)
	}
	queued, err := s.deps.Store.FindByID(ctx, p.SyncID)
	if err != nil {
		return err
	}
	if queued == nil {
		s.logger.InfoContext(ctx, "secret sync not found, skipping", slog.String("syncId", p.SyncID.String()))
		return nil
	}
	connectionID := queued.ConnectionID()

	release, err := s.deps.Locks.Acquire(ctx, p.SyncID)
	if err != nil {
		s.logger.InfoContext(ctx, "failed to acquire secret sync lock", slog.String("syncId", p.SyncID.String()), slog.String("job", job.Name), slog.Any("error", err))
		return s.handleLockFailure(ctx, job, kind, p)
	}
	defer func() {
		if err := release(context.WithoutCancel(ctx)); err != nil {
			s.logger.WarnContext(ctx, "releasing secret sync lock", slog.String("syncId", p.SyncID.String()), slog.Any("error", err))
		}
	}()

	if kind == models.JobSync {
		admitted, err := s.deps.ConnectionSlots.TryAdmit(ctx, connectionID)
		if err != nil {
			return err
		}
		if !admitted {
			s.logger.InfoContext(ctx, "secret sync connection concurrency limit reached", slog.String("syncId", p.SyncID.String()), slog.String("connectionId", connectionID.String()))
			return s.handleLockFailure(ctx, job, kind, p)
		}
		defer func() {
			if err := s.deps.ConnectionSlots.Release(context.WithoutCancel(ctx), connectionID); err != nil {
				s.logger.WarnContext(ctx, "releasing secret sync connection slot", slog.String("connectionId", connectionID.String()), slog.Any("error", err))
			}
		}()
	}

	sync, err := s.deps.Store.FindByID(ctx, p.SyncID)
	if err != nil {
		return err
	}
	if sync == nil {
		return nil
	}
	if kind == models.JobSync && sync.ConnectionID() != connectionID {
		return s.handleLockFailure(ctx, job, kind, p)
	}

	switch kind {
	case models.JobSync:
		return s.runSync(ctx, job, sync)
	case models.JobImport:
		return s.runImport(ctx, job, sync, p.ImportBehavior)
	default:
		return s.runRemove(ctx, job, sync, p.DeleteSyncOnComplete)
	}
}

// handleLockFailure puts a sync job back to wait for the sync to be free, until it has waited too
// often; an import or remove job fails straight away, since the API refuses to start one while the
// sync is busy.
func (s *Service) handleLockFailure(ctx context.Context, job *queue.Job, kind models.JobKind, p jobPayload) error {
	if kind == models.JobSync && p.FailedToAcquireLockCount < lockRequeueLimit {
		return s.deps.Jobs.RequeueSync(ctx, p.SyncID, p.FailedToAcquireLockCount+1)
	}
	sync, err := s.deps.Store.FindByID(ctx, p.SyncID)
	if err != nil || sync == nil {
		return err
	}
	sync.FailToStart(kind, job.ID, lockFailureMessage)
	saved, err := s.deps.Store.SaveJob(ctx, sync, kind)
	if err != nil || saved == nil {
		return err
	}
	return s.deps.Failures.QueueFailureNotifications(ctx, saved, kind)
}

func (s *Service) runSync(ctx context.Context, job *queue.Job, sync *models.SecretSync) error {
	if err := s.enterpriseCheck(ctx, sync.Destination(), sync.Connection().OrgID, "Failed to sync secrets due to plan restriction. Upgrade plan to access enterprise secret syncs."); err != nil {
		return err
	}
	sync.MarkRunning(models.JobSync)
	if _, err := s.deps.Store.SaveJob(ctx, sync, models.JobSync); err != nil {
		return err
	}

	runErr := s.syncSecrets(ctx, sync)
	ranAt := time.Now()
	message := ""
	if runErr != nil {
		message = syncErrorMessage(runErr)
		s.logger.ErrorContext(ctx, "secret sync failed", slog.String("syncId", sync.ID().String()), slog.String("destination", string(sync.Destination())), slog.Any("error", runErr))
	}
	final := runErr == nil || isPermanent(runErr) || job.AttemptsMade+1 >= job.MaxAttempts
	status := jobStatus(runErr)
	s.recordJobAudit(ctx, sync, auditlog.EventTypeSecretSyncSyncSecrets, auditlog.SecretSyncSyncSecretsEventMetadata{
		ConnectionID: sync.ConnectionID().String(), FolderID: folderIDText(sync), Destination: string(sync.Destination()),
		DestinationConfig: sync.DestinationConfig(), SyncOptions: sync.SyncOptions(), SyncStatus: &status,
		SyncID: sync.ID().String(), SyncMessage: optional(message), JobID: job.ID, JobRanAt: ranAt,
	})
	if final {
		if err := s.finishJob(ctx, sync, models.JobSync, job.ID, ranAt, message); err != nil {
			return err
		}
	}
	if runErr != nil && !isPermanent(runErr) {
		return runErr
	}
	return nil
}

func (s *Service) syncSecrets(ctx context.Context, sync *models.SecretSync) error {
	def, err := definitionFor(sync)
	if err != nil {
		return err
	}
	destSync, err := s.providerSync(ctx, sync)
	if err != nil {
		return err
	}
	payload, err := s.buildPayload(ctx, sync, true)
	if err != nil {
		return err
	}
	behavior := models.InitialSyncBehavior(models.OptionString(sync.SyncOptions(), "initialSyncBehavior"))
	if sync.Record().Sync.At == nil && behavior != "" && behavior != models.InitialSyncOverwriteDestination {
		importBehavior := models.ImportPrioritizeDestination
		if behavior == models.InitialSyncImportPrioritizeSource {
			importBehavior = models.ImportPrioritizeSource
		}
		if _, err := s.importSecrets(ctx, sync, def, destSync, importBehavior); err != nil {
			return err
		}
		if payload, err = s.buildPayload(ctx, sync, true); err != nil {
			return err
		}
	}
	return def.Impl.Sync(ctx, s.deps.Providers, destSync, payload)
}

func (s *Service) runImport(ctx context.Context, job *queue.Job, sync *models.SecretSync, behavior models.ImportBehavior) error {
	if err := s.enterpriseCheck(ctx, sync.Destination(), sync.Connection().OrgID, "Failed to import secrets due to plan restriction. Upgrade plan to access enterprise secret syncs."); err != nil {
		return err
	}
	sync.MarkRunning(models.JobImport)
	if _, err := s.deps.Store.SaveJob(ctx, sync, models.JobImport); err != nil {
		return err
	}

	var result importResult
	runErr := func() error {
		def, err := definitionFor(sync)
		if err != nil {
			return err
		}
		destSync, err := s.providerSync(ctx, sync)
		if err != nil {
			return err
		}
		result, err = s.importSecrets(ctx, sync, def, destSync, behavior)
		return err
	}()
	ranAt := time.Now()
	message := ""
	if runErr != nil {
		message = syncErrorMessage(runErr)
		s.logger.ErrorContext(ctx, "secret sync import failed", slog.String("syncId", sync.ID().String()), slog.Any("error", runErr))
	}
	status := jobStatus(runErr)
	metadata := auditlog.SecretSyncImportSecretsEventMetadata{
		ConnectionID: sync.ConnectionID().String(), FolderID: folderIDText(sync), Destination: string(sync.Destination()),
		DestinationConfig: sync.DestinationConfig(), SyncOptions: sync.SyncOptions(), ImportStatus: &status,
		SyncID: sync.ID().String(), ImportMessage: optional(message), JobID: job.ID, JobRanAt: ranAt,
		ImportBehavior: string(behavior), Environment: optional(sync.EnvironmentSlug()), SecretPath: optional(sync.SecretPath()),
	}
	if env := sync.Record().Environment; env != nil {
		metadata.EnvironmentName = &env.Name
	}
	if runErr == nil {
		count := len(result.created) + len(result.updated)
		metadata.ImportedSecretCount = &count
		metadata.CreatedSecretKeys, metadata.UpdatedSecretKeys, metadata.SkippedSecretKeys = result.created, result.updated, result.skipped
	}
	s.recordJobAudit(ctx, sync, auditlog.EventTypeSecretSyncImportSecrets, metadata)
	if err := s.finishJob(ctx, sync, models.JobImport, job.ID, ranAt, message); err != nil {
		return err
	}
	if runErr != nil && !isPermanent(runErr) {
		return runErr
	}
	return nil
}

func (s *Service) runRemove(ctx context.Context, job *queue.Job, sync *models.SecretSync, deleteSyncOnComplete bool) error {
	if err := s.enterpriseCheck(ctx, sync.Destination(), sync.Connection().OrgID, "Failed to remove secrets due to plan restriction. Upgrade plan to access enterprise secret syncs."); err != nil {
		return err
	}
	sync.MarkRunning(models.JobRemove)
	if _, err := s.deps.Store.SaveJob(ctx, sync, models.JobRemove); err != nil {
		return err
	}

	runErr := func() error {
		def, err := definitionFor(sync)
		if err != nil {
			return err
		}
		destSync, err := s.providerSync(ctx, sync)
		if err != nil {
			return err
		}
		payload, err := s.buildPayload(ctx, sync, true)
		if err != nil {
			return err
		}
		return def.Impl.Remove(ctx, s.deps.Providers, destSync, payload.TolerateConflicts())
	}()
	ranAt := time.Now()
	message := ""
	if runErr != nil {
		message = syncErrorMessage(runErr)
		s.logger.ErrorContext(ctx, "secret sync remove failed", slog.String("syncId", sync.ID().String()), slog.Any("error", runErr))
	}
	status := jobStatus(runErr)
	s.recordJobAudit(ctx, sync, auditlog.EventTypeSecretSyncRemoveSecrets, auditlog.SecretSyncRemoveSecretsEventMetadata{
		ConnectionID: sync.ConnectionID().String(), FolderID: folderIDText(sync), Destination: string(sync.Destination()),
		DestinationConfig: sync.DestinationConfig(), SyncOptions: sync.SyncOptions(), RemoveStatus: &status,
		SyncID: sync.ID().String(), RemoveMessage: optional(message), JobID: job.ID, JobRanAt: ranAt,
	})
	if runErr == nil && deleteSyncOnComplete {
		return s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
			if err := s.deps.Alerts.DeleteForSync(ctx, tx, sync.ID()); err != nil {
				return err
			}
			return st.Syncs.Delete(ctx, sync.ID())
		})
	}
	if err := s.finishJob(ctx, sync, models.JobRemove, job.ID, ranAt, message); err != nil {
		return err
	}
	if runErr != nil && !isPermanent(runErr) {
		return runErr
	}
	return nil
}

// finishJob stores a job's outcome and, when it failed, queues the failure notifications.
// TODO(port): alerting: emit the secret-sync failed alert event in the same transaction.
func (s *Service) finishJob(ctx context.Context, sync *models.SecretSync, kind models.JobKind, jobID string, ranAt time.Time, failure string) error {
	sync.FinishJob(kind, jobID, ranAt, failure)
	saved, err := s.deps.Store.SaveJob(ctx, sync, kind)
	if err != nil || saved == nil || failure == "" {
		return err
	}
	return s.deps.Failures.QueueFailureNotifications(ctx, saved, kind)
}

func (s *Service) recordJobAudit(ctx context.Context, sync *models.SecretSync, eventType auditlog.EventType, metadata any) {
	actor := auditlog.PlatformActor()
	err := s.deps.Audit.RecordOrFail(ctx, &auth.Identity{Actor: auth.ActorTypePlatform, OrgID: sync.Connection().OrgID}, &auditlog.RecordInput{
		ProjectID: sync.ProjectID(), Actor: &actor, Event: auditlog.Event{Type: eventType, Metadata: metadata},
	})
	if err != nil {
		s.logger.ErrorContext(ctx, "recording secret sync job audit log", slog.String("syncId", sync.ID().String()), slog.Any("error", err))
	}
}

func definitionFor(sync *models.SecretSync) (*provider.Definition, error) {
	def, ok := provider.Get(provider.Slug(sync.Destination()))
	if ok && def.Deferred() {
		return nil, &provider.Error{Message: def.WriteError().Error(), Permanent: true}
	}
	if !ok || def.Impl == nil {
		// TODO(port): secret-sync-core: run syncs for the destinations that only validate config.
		return nil, &provider.Error{Message: fmt.Sprintf("%s syncs cannot run in this version of Infisical yet.", sync.Destination().Name()), Permanent: true}
	}
	return def, nil
}

func (s *Service) providerSync(ctx context.Context, sync *models.SecretSync) (*provider.Sync, error) {
	conn, err := s.deps.Credentials.Reveal(ctx, sync.ConnectionID())
	if err != nil {
		return nil, err
	}
	config, err := json.Marshal(sync.DestinationConfig())
	if err != nil {
		return nil, fmt.Errorf("secretsync: encoding destination config: %w", err)
	}
	options := sync.SyncOptions()
	return &provider.Sync{
		ID: sync.ID(), ProjectID: sync.ProjectID(), Environment: sync.EnvironmentSlug(), DestinationConfig: config,
		Options: provider.Options{
			KeySchema:             sync.KeySchema(),
			DisableSecretDeletion: models.OptionBool(options, "disableSecretDeletion"),
			AutoRedeployServices:  models.OptionBool(options, "autoRedeployServices"),
			AutoRedeploy:          models.OptionBool(options, "autoRedeploy"),
		},
		Connection: conn,
	}, nil
}

func (s *Service) buildPayload(ctx context.Context, sync *models.SecretSync, includeImports bool) (*Payload, error) {
	rec := sync.Record()
	if rec.FolderID == nil || rec.Environment == nil || rec.Folder == nil {
		return nil, &provider.Error{Message: missingSourceMessage, Permanent: true}
	}
	folders, err := s.syncedFolders(ctx, sync.ProjectID(), rec.Environment.Slug, *rec.Folder, sync.IncludesSubFolders())
	if err != nil {
		var apiErr *errutil.Error
		if errors.As(err, &apiErr) && apiErr.Status == 400 {
			return nil, &provider.Error{Message: apiErr.Message, Permanent: true}
		}
		return nil, err
	}
	secrets, err := s.deps.Secrets.Secrets(ctx, sync.ProjectID(), rec.Environment.Slug, folders, includeImports)
	if err != nil {
		return nil, err
	}
	return NewPayload(secrets, rec.Environment.Slug, sync.KeySchema()), nil
}

type importResult struct {
	created, updated, skipped []string
}

// importSecrets writes the destination's secrets into the sync's source folder. A secret that
// exists on both sides with another value is overwritten only when the destination has priority;
// an empty destination value never overwrites.
func (s *Service) importSecrets(ctx context.Context, sync *models.SecretSync, def *provider.Definition, destSync *provider.Sync, behavior models.ImportBehavior) (importResult, error) {
	if err := s.enterpriseCheck(ctx, sync.Destination(), sync.Connection().OrgID, "Failed to import secrets due to plan restriction. Upgrade plan to access enterprise secret syncs."); err != nil {
		return importResult{}, err
	}
	rec := sync.Record()
	if rec.Environment == nil || rec.Folder == nil {
		return importResult{}, errors.New(missingSourceMessage)
	}
	if !def.CanImportSecrets {
		return importResult{}, &provider.Error{Message: provider.NoImport(def.Destination).Error(), Permanent: true}
	}
	found, err := def.Impl.Get(ctx, s.deps.Providers, destSync)
	if err != nil {
		return importResult{}, err
	}
	imported := stripKeySchema(found, rec.Environment.Slug, sync.KeySchema())
	if len(imported) == 0 {
		return importResult{}, nil
	}
	current, err := s.buildPayload(ctx, sync, false)
	if err != nil {
		return importResult{}, err
	}
	existing := map[string]string{}
	for _, secret := range current.Secrets() {
		existing[secret.Key] = secret.Value
	}

	var toCreate, toUpdate []ImportedSecret
	var emptyValueKeys []string
	for _, key := range provider.SortedKeys(imported) {
		entry := imported[key]
		secret := ImportedSecret{Key: key, Value: entry.Value, Comment: entry.Comment, SkipMultilineEncoding: entry.SkipMultilineEncoding}
		value, exists := existing[key]
		switch {
		case !exists:
			toCreate = append(toCreate, secret)
		case value == entry.Value:
		case entry.Value == "":
			emptyValueKeys = append(emptyValueKeys, key)
		default:
			toUpdate = append(toUpdate, secret)
		}
	}
	var toOverwrite, toSkip []ImportedSecret
	if behavior == models.ImportPrioritizeDestination {
		toOverwrite = toUpdate
	} else {
		toSkip = toUpdate
	}

	if len(toCreate) > 0 {
		if err := s.deps.SecretWriter.CreateMany(ctx, sync.ProjectID(), rec.Environment.Slug, rec.Folder.Path, toCreate); err != nil {
			return importResult{}, err
		}
	}
	if len(toOverwrite) > 0 {
		if err := s.deps.SecretWriter.UpdateMany(ctx, sync.ProjectID(), rec.Environment.Slug, rec.Folder.Path, toOverwrite); err != nil {
			return importResult{}, err
		}
	}
	return importResult{
		created: importedKeys(toCreate),
		updated: importedKeys(toOverwrite),
		skipped: append(importedKeys(toSkip), emptyValueKeys...),
	}, nil
}

func importedKeys(secrets []ImportedSecret) []string {
	keys := make([]string, len(secrets))
	for i, secret := range secrets {
		keys[i] = secret.Key
	}
	return keys
}

// stripKeySchema keeps the destination keys the sync's key schema could have written and names
// each by the secret key inside it.
func stripKeySchema(found provider.SecretMap, environment, schema string) provider.SecretMap {
	if schema == "" {
		return found
	}
	pattern := models.KeyWithSchema("{{secretKey}}", environment, schema)
	parts := strings.Split(pattern, "{{secretKey}}")
	prefix, suffix := parts[0], parts[len(parts)-1]
	out := provider.SecretMap{}
	for key, entry := range found {
		if !provider.MatchesSchema(key, environment, schema) || !strings.HasPrefix(key, prefix) || !strings.HasSuffix(key, suffix) {
			continue
		}
		out[key[len(prefix):len(key)-len(suffix)]] = entry
	}
	return out
}

func isPermanent(err error) bool {
	var syncErr *provider.Error
	return errors.As(err, &syncErr) && syncErr.Permanent
}

func jobStatus(err error) string {
	if err != nil {
		return string(models.StatusFailed)
	}
	return string(models.StatusSucceeded)
}

// syncErrorMessage is the message stored for a failed job (parseSyncErrorMessage in TS).
func syncErrorMessage(err error) string {
	var message string
	var syncErr *provider.Error
	var apiErr *provider.APIError
	switch {
	case errors.As(err, &syncErr):
		detail := map[string]any{}
		if syncErr.SecretKey != "" {
			detail["secretKey"] = syncErr.SecretKey
		}
		if syncErr.Message != "" {
			detail["message"] = syncErr.Message
		}
		if errors.As(syncErr.Err, &apiErr) {
			if apiErr.Body != nil {
				detail["error"] = apiErr.Body
			}
		} else if syncErr.Err != nil {
			detail["error"] = syncErr.Err.Error()
		}
		encoded, _ := json.Marshal(detail)
		message = string(encoded)
	default:
		message = err.Error()
	}
	if message == "" {
		message = "An unknown error occurred."
	}
	if len(message) > maxSyncMessageLength {
		message = message[:maxSyncMessageLength-3] + "..."
	}
	return message
}

func folderIDText(sync *models.SecretSync) *string {
	if id := sync.FolderID(); id != nil {
		text := id.String()
		return &text
	}
	return nil
}

func optional(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}
