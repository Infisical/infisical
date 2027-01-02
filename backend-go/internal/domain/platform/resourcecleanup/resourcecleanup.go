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
	return inOrder(ctx,
		j.ClientSecrets.PruneExpiredClientSecrets,
		j.SharedSecrets.PruneExpiredSharedSecrets,
		j.SharedSecrets.PruneExpiredSecretRequests,
		j.Notifications.PruneExpiredNotifications,
		j.KeyValues.PruneExpiredKeys,
		j.ScepTransactions.PruneExpiredTransactions,
		j.DeviceVerifications.PruneExpired,
		j.TokenRevocations.PruneExpiredRevocations,
	)
}

// SecretVersionCleanup runs at 01:30; it is the heavy one.
type SecretVersionCleanup struct {
	SecretVersions   ExcessVersionPruner
	SecretVersionsV2 SecretVersionV2Pruner
	FolderVersions   ExcessVersionPruner
}

func (j *SecretVersionCleanup) run(ctx context.Context) error {
	return inOrder(ctx,
		j.SecretVersionsV2.PruneOrphanedVersions,
		j.SecretVersions.PruneExcessVersions,
		j.SecretVersionsV2.PruneExcessVersions,
		j.FolderVersions.PruneExcessVersions,
	)
}

// DailyNotification runs at midnight.
type DailyNotification struct {
	ServiceTokens   ExpiringTokenNotifier
	ScimTokens      ExpiringTokenNotifier
	Invitations     InvitationReminder
	AuditLogStorage AuditLogVolumeChecker
}

func (j *DailyNotification) run(ctx context.Context) error {
	return inOrder(ctx,
		j.ServiceTokens.NotifyExpiringTokens,
		j.ScimTokens.NotifyExpiringTokens,
		j.Invitations.NotifyInvitedUsers,
		j.AuditLogStorage.CheckVolumeMigrationAlert,
	)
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
	if err := j.AccessTokens.PruneExpiredTokens(ctx); err != nil {
		return err
	}
	newlyExpired, err := j.Approvals.ExpireOverdueRequests(ctx)
	if err != nil {
		return err
	}
	if newlyExpired > 0 {
		if err := j.CertificateRequests.MarkExpiredApprovalRequests(ctx); err != nil {
			return err
		}
	}
	return inOrder(ctx,
		j.Approvals.ExpireOverdueGrants,
		j.HoneyTokens.QueueFolderlessHoneyTokenCleanup,
		j.AgentVaultSecrets.DeleteSecretsOfEndedSessions,
		j.AgentVaultFiles.DeleteFilesOfEndedSessions,
	)
}

func inOrder(ctx context.Context, steps ...func(context.Context) error) error {
	for _, step := range steps {
		if err := step(ctx); err != nil {
			return err
		}
	}
	return nil
}

// Jobs are the four crons. A nil job is not scheduled; a non-nil job must have
// every field set.
type Jobs struct {
	DailyCleanup         *DailyCleanup
	SecretVersionCleanup *SecretVersionCleanup
	DailyNotification    *DailyNotification
	FrequentCleanup      *FrequentCleanup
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

// Register schedules the non-nil jobs on the cron manager.
func Register(ctx context.Context, registrar cron.Registrar, logger *slog.Logger, cfg Config, jobs Jobs) error {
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

	if job := jobs.DailyCleanup; job != nil {
		if err := schedule(cron.JobDailyResourceCleanup, "30 0 * * *", 15*time.Minute, dailyRunHashTTL, job.run); err != nil {
			return err
		}
	}
	if job := jobs.SecretVersionCleanup; job != nil {
		if err := schedule(cron.JobDailySecretVersionCleanup, "30 1 * * *", 45*time.Minute, dailyRunHashTTL, job.run); err != nil {
			return err
		}
	}
	if job := jobs.DailyNotification; job != nil {
		if err := schedule(cron.JobDailyResourceNotification, "0 0 * * *", 15*time.Minute, dailyRunHashTTL, job.run); err != nil {
			return err
		}
	}
	if job := jobs.FrequentCleanup; job != nil {
		if err := schedule(cron.JobFrequentResourceCleanup, "0 * * * *", 10*time.Minute, frequentRunHashTTL, job.run); err != nil {
			return err
		}
	}
	return nil
}
