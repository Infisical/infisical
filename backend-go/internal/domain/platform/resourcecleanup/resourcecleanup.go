// Package resourcecleanup schedules the instance-wide housekeeping crons: four
// jobs that each call a fixed sequence of prune, expire and notify operations
// owned by other capabilities.
//
// It has no state of its own, so there are no models or store: a job is a
// struct listing the operations it runs, in order, as small interfaces. A step
// that fails aborts the run, and the cron manager retries the whole job, so
// every operation must be safe to repeat.
package resourcecleanup

import (
	"context"
	"fmt"
	"log/slog"
	"time"

	"github.com/infisical/api/internal/platform/cron"
)

type (
	ClientSecretPruner interface {
		PruneExpiredClientSecrets(ctx context.Context) error
	}
	SharedSecretPruner interface {
		PruneExpiredSharedSecrets(ctx context.Context) error
		PruneExpiredSecretRequests(ctx context.Context) error
	}
	NotificationPruner interface {
		PruneExpiredNotifications(ctx context.Context) error
	}
	KeyValuePruner interface {
		PruneExpiredKeys(ctx context.Context) error
	}
	ScepTransactionPruner interface {
		PruneExpiredTransactions(ctx context.Context) error
	}
	DeviceVerificationPruner interface {
		PruneExpired(ctx context.Context) error
	}
	TokenRevocationPruner interface {
		PruneExpiredRevocations(ctx context.Context) error
	}
	AccessTokenPruner interface {
		PruneExpiredTokens(ctx context.Context) error
	}
	ExcessVersionPruner interface {
		PruneExcessVersions(ctx context.Context) error
	}
	SecretVersionV2Pruner interface {
		ExcessVersionPruner
		PruneOrphanedVersions(ctx context.Context) error
	}
	ExpiringTokenNotifier interface {
		NotifyExpiringTokens(ctx context.Context) error
	}
	InvitationReminder interface {
		NotifyInvitedUsers(ctx context.Context) error
	}
	AuditLogVolumeChecker interface {
		CheckVolumeMigrationAlert(ctx context.Context) error
	}
	ApprovalExpirer interface {
		// ExpireOverdueRequests returns how many requests it expired.
		ExpireOverdueRequests(ctx context.Context) (int, error)
		ExpireOverdueGrants(ctx context.Context) error
	}
	CertificateRequestExpirer interface {
		MarkExpiredApprovalRequests(ctx context.Context) error
	}
	HoneyTokenCleanupQueuer interface {
		QueueFolderlessHoneyTokenCleanup(ctx context.Context) error
	}
	AgentVaultSecretPruner interface {
		DeleteSecretsOfEndedSessions(ctx context.Context) error
	}
	AgentVaultFilePruner interface {
		DeleteFilesOfEndedSessions(ctx context.Context) error
	}
)

// DailyCleanup runs at 00:30.
type DailyCleanup struct {
	ClientSecrets       ClientSecretPruner
	SharedSecrets       SharedSecretPruner
	Notifications       NotificationPruner
	KeyValues           KeyValuePruner
	ScepTransactions    ScepTransactionPruner
	DeviceVerifications DeviceVerificationPruner
	TokenRevocations    TokenRevocationPruner
}

func (j *DailyCleanup) run(ctx context.Context) error {
	var steps []step
	if j.ClientSecrets != nil {
		steps = append(steps, j.ClientSecrets.PruneExpiredClientSecrets)
	}
	if j.SharedSecrets != nil {
		steps = append(steps, j.SharedSecrets.PruneExpiredSharedSecrets, j.SharedSecrets.PruneExpiredSecretRequests)
	}
	if j.Notifications != nil {
		steps = append(steps, j.Notifications.PruneExpiredNotifications)
	}
	if j.KeyValues != nil {
		steps = append(steps, j.KeyValues.PruneExpiredKeys)
	}
	if j.ScepTransactions != nil {
		steps = append(steps, j.ScepTransactions.PruneExpiredTransactions)
	}
	if j.DeviceVerifications != nil {
		steps = append(steps, j.DeviceVerifications.PruneExpired)
	}
	if j.TokenRevocations != nil {
		steps = append(steps, j.TokenRevocations.PruneExpiredRevocations)
	}
	return inOrder(ctx, steps)
}

// SecretVersionCleanup runs at 01:30; it is the heavy one.
type SecretVersionCleanup struct {
	SecretVersions   ExcessVersionPruner
	SecretVersionsV2 SecretVersionV2Pruner
	FolderVersions   ExcessVersionPruner
}

func (j *SecretVersionCleanup) run(ctx context.Context) error {
	var steps []step
	if j.SecretVersionsV2 != nil {
		steps = append(steps, j.SecretVersionsV2.PruneOrphanedVersions)
	}
	if j.SecretVersions != nil {
		steps = append(steps, j.SecretVersions.PruneExcessVersions)
	}
	if j.SecretVersionsV2 != nil {
		steps = append(steps, j.SecretVersionsV2.PruneExcessVersions)
	}
	if j.FolderVersions != nil {
		steps = append(steps, j.FolderVersions.PruneExcessVersions)
	}
	return inOrder(ctx, steps)
}

// DailyNotification runs at midnight.
type DailyNotification struct {
	ServiceTokens   ExpiringTokenNotifier
	ScimTokens      ExpiringTokenNotifier
	Invitations     InvitationReminder
	AuditLogStorage AuditLogVolumeChecker
}

func (j *DailyNotification) run(ctx context.Context) error {
	var steps []step
	if j.ServiceTokens != nil {
		steps = append(steps, j.ServiceTokens.NotifyExpiringTokens)
	}
	if j.ScimTokens != nil {
		steps = append(steps, j.ScimTokens.NotifyExpiringTokens)
	}
	if j.Invitations != nil {
		steps = append(steps, j.Invitations.NotifyInvitedUsers)
	}
	if j.AuditLogStorage != nil {
		steps = append(steps, j.AuditLogStorage.CheckVolumeMigrationAlert)
	}
	return inOrder(ctx, steps)
}

// FrequentCleanup runs every hour.
type FrequentCleanup struct {
	AccessTokens        AccessTokenPruner
	Approvals           ApprovalExpirer
	CertificateRequests CertificateRequestExpirer
	HoneyTokens         HoneyTokenCleanupQueuer
	AgentVaultSecrets   AgentVaultSecretPruner
	AgentVaultFiles     AgentVaultFilePruner
}

func (j *FrequentCleanup) run(ctx context.Context) error {
	var steps []step
	if j.AccessTokens != nil {
		steps = append(steps, j.AccessTokens.PruneExpiredTokens)
	}
	if j.Approvals != nil {
		steps = append(steps, j.expireApprovalRequests, j.Approvals.ExpireOverdueGrants)
	}
	if j.HoneyTokens != nil {
		steps = append(steps, j.HoneyTokens.QueueFolderlessHoneyTokenCleanup)
	}
	if j.AgentVaultSecrets != nil {
		steps = append(steps, j.AgentVaultSecrets.DeleteSecretsOfEndedSessions)
	}
	if j.AgentVaultFiles != nil {
		steps = append(steps, j.AgentVaultFiles.DeleteFilesOfEndedSessions)
	}
	return inOrder(ctx, steps)
}

// expireApprovalRequests rejects the certificate requests whose approval just expired.
func (j *FrequentCleanup) expireApprovalRequests(ctx context.Context) error {
	newlyExpired, err := j.Approvals.ExpireOverdueRequests(ctx)
	if err != nil {
		return err
	}
	if newlyExpired > 0 && j.CertificateRequests != nil {
		return j.CertificateRequests.MarkExpiredApprovalRequests(ctx)
	}
	return nil
}

type step func(context.Context) error

func inOrder(ctx context.Context, steps []step) error {
	for _, run := range steps {
		if err := run(ctx); err != nil {
			return err
		}
	}
	return nil
}

// Jobs are the four crons. An operation left nil is skipped: its owning
// capability is not wired, and the rest of the job still runs.
type Jobs struct {
	DailyCleanup         DailyCleanup
	SecretVersionCleanup SecretVersionCleanup
	DailyNotification    DailyNotification
	FrequentCleanup      FrequentCleanup
}

type Config struct {
	// DevelopmentMode (DAILY_RESOURCE_CLEAN_UP_DEVELOPMENT_MODE) runs every job each five minutes.
	DevelopmentMode bool
	// IsSecondaryInstance turns every job off: the primary instance does the housekeeping.
	IsSecondaryInstance bool
}

const (
	dailyRunHashTTL    = 3 * 24 * time.Hour
	frequentRunHashTTL = 24 * time.Hour
	devTimeout         = 5 * time.Minute
	devPattern         = "*/5 * * * *"
)

// Register schedules the four jobs on the cron manager.
func Register(ctx context.Context, registrar cron.Registrar, logger *slog.Logger, cfg Config, jobs *Jobs) error {
	if cfg.DevelopmentMode {
		logger.WarnContext(ctx, "Daily Resource Clean Up is in development mode.")
	}
	schedule := func(name, pattern string, timeout, runHashTTL time.Duration, run func(context.Context) error) error {
		if cfg.DevelopmentMode {
			pattern, timeout = devPattern, devTimeout
		}
		err := registrar.Register(cron.Job{
			Name:           name,
			Pattern:        pattern,
			RunHashTTL:     runHashTTL,
			HandlerTimeout: timeout,
			LeaseDuration:  timeout,
			Disabled:       cfg.IsSecondaryInstance,
			Handler: func(ctx context.Context) error {
				logger.InfoContext(ctx, fmt.Sprintf("cron[%s]: task started", name))
				return run(ctx)
			},
		})
		if err != nil {
			return fmt.Errorf("resourcecleanup: register %s: %w", name, err)
		}
		return nil
	}

	if err := schedule(cron.JobDailyResourceCleanup, "30 0 * * *", 15*time.Minute, dailyRunHashTTL, jobs.DailyCleanup.run); err != nil {
		return err
	}
	if err := schedule(cron.JobDailySecretVersionCleanup, "30 1 * * *", 45*time.Minute, dailyRunHashTTL, jobs.SecretVersionCleanup.run); err != nil {
		return err
	}
	if err := schedule(cron.JobDailyResourceNotification, "0 0 * * *", 15*time.Minute, dailyRunHashTTL, jobs.DailyNotification.run); err != nil {
		return err
	}
	return schedule(cron.JobFrequentResourceCleanup, "0 * * * *", 10*time.Minute, frequentRunHashTTL, jobs.FrequentCleanup.run)
}
