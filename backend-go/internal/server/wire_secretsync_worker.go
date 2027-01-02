package server

import (
	"context"
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"time"

	"github.com/google/uuid"

	appconnservice "github.com/infisical/api/internal/domain/platform/appconnection/service"
	syncmodels "github.com/infisical/api/internal/domain/secretsmanager/secretsync/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/provider"
	syncservice "github.com/infisical/api/internal/domain/secretsmanager/secretsync/service"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/queue"
	secretsvc "github.com/infisical/api/internal/services/secretmanager/secret"
)

const (
	secretSyncLockDuration = 5 * time.Minute
	secretSyncRequeueAfter = 30 * time.Second
	secretSyncJitter       = 10 * time.Second
	// The TS worker admits five sync jobs per connection; the counter ages out after half of the
	// time a job may spend requeued (30 s x 120 / 2), so a crashed worker cannot hold a slot forever.
	secretSyncConnectionLimit   = 5
	secretSyncConnectionSlotTTL = 30 * time.Minute
)

var secretSyncRetry = &queue.Backoff{Type: "exponential", Delay: 3 * time.Second}

type syncLocks struct{ keyStore keystore.KeyStore }

func (l syncLocks) Acquire(ctx context.Context, syncID uuid.UUID) (func(context.Context) error, error) {
	lock, err := l.keyStore.AcquireLock(ctx, []string{keystore.PrefixSecretSyncLock(syncID.String())}, secretSyncLockDuration, nil)
	if err != nil {
		return nil, err
	}
	return lock.Release, nil
}

type syncConnectionSlots struct{ keyStore keystore.KeyStore }

func (s syncConnectionSlots) TryAdmit(ctx context.Context, connectionID uuid.UUID) (bool, error) {
	count, err := s.keyStore.IncrementByAndRefreshExpiryIfUnderLimit(ctx,
		keystore.PrefixAppConnectionConcurrentJobs(connectionID.String(), ""), secretSyncConnectionLimit, secretSyncConnectionSlotTTL)
	if err != nil {
		return false, err
	}
	return count != keystore.Rejected, nil
}

func (s syncConnectionSlots) Release(ctx context.Context, connectionID uuid.UUID) error {
	_, err := s.keyStore.DecrementByOrDelete(ctx, keystore.PrefixAppConnectionConcurrentJobs(connectionID.String(), ""))
	return err
}

type syncCredentials struct {
	conns func() *appconnservice.Service
}

func (c syncCredentials) Reveal(ctx context.Context, connectionID uuid.UUID) (provider.Connection, error) {
	// The primary: credentials refreshed by another job must not be read stale from a replica.
	revealed, err := c.conns().Reveal(ctx, connectionID, pgtx.Primary)
	if err != nil {
		return provider.Connection{}, err
	}
	if revealed == nil {
		return provider.Connection{}, &provider.Error{Message: fmt.Sprintf("App connection with ID %s not found", connectionID), Permanent: true}
	}
	credentials, err := json.Marshal(revealed.Credentials)
	if err != nil {
		return provider.Connection{}, fmt.Errorf("syncCredentials.Reveal: %w", err)
	}
	return provider.Connection{
		ID: revealed.ID, OrgID: revealed.OrgID, App: string(revealed.App), Method: revealed.Method,
		GatewayID: revealed.GatewayID, GatewayPoolID: revealed.GatewayPoolID, Credentials: credentials, CredentialsHash: revealed.CredentialsHash,
	}, nil
}

// syncSecrets reads each synced folder the way the TS payload builder does: its shared secrets,
// then (with imports) the secrets it imports under keys it does not define itself, every value
// decrypted and its references expanded.
// TODO(port): secrets: read through the secrets domain once it is on the new layout.
type syncSecrets struct{ secrets *secretsvc.Service }

func (s syncSecrets) Secrets(ctx context.Context, projectID, environment string, folders []syncmodels.Folder, includeImports bool) ([]syncservice.SourceSecret, error) {
	var out []syncservice.SourceSecret
	for _, folder := range folders {
		listed, err := s.secrets.ListSecrets(ctx, &secretsvc.ListSecretsOpts{ProjectID: projectID, Environment: environment, SecretPath: folder.Path})
		if err != nil {
			return nil, err
		}
		var pool []*secretsvc.ProcessedSecret
		for _, sec := range listed.AllSecrets() {
			if sec.Secret.Type == "shared" {
				pool = append(pool, sec)
			}
		}
		secretsvc.NewSecretExpander(pool, secretsvc.ExpandOpts{
			FetchAbsoluteSecrets: func(refs []secretsvc.AbsoluteSecretRef) []*secretsvc.ProcessedSecret {
				return s.secrets.FetchAbsoluteSecrets(ctx, refs, secretsvc.AbsoluteFetchOpts{
					ProjectID: projectID, FolderLookup: listed.FolderLookup, CipherPair: listed.CipherPair,
				})
			},
		}).Expand()

		seen := map[string]bool{}
		for _, sec := range pool {
			if seen[sec.Secret.Key] || (sec.IsImported && !includeImports) {
				continue
			}
			seen[sec.Secret.Key] = true
			entry := syncservice.SourceSecret{
				Key: sec.Secret.Key, Path: folder.Path, Value: sec.Value, ID: sec.Secret.ID.String(), Comment: sec.Comment,
			}
			if sec.Secret.SkipMultilineEncoding.Valid {
				skip := sec.Secret.SkipMultilineEncoding.V
				entry.SkipMultilineEncoding = &skip
			}
			out = append(out, entry)
		}
	}
	return out, nil
}

// TODO(port): secrets: create and update secrets through the secrets service (approvals,
// versions, references and limits) once it is on the new layout.
type syncSecretWriter struct{}

func (syncSecretWriter) CreateMany(context.Context, string, string, string, []syncservice.ImportedSecret) error {
	return errutil.NotImplemented("Importing secrets from a sync destination is not implemented yet")
}

func (syncSecretWriter) UpdateMany(context.Context, string, string, string, []syncservice.ImportedSecret) error {
	return errutil.NotImplemented("Importing secrets from a sync destination is not implemented yet")
}

type syncFailureNotices struct{ queue *queue.Service }

func (n syncFailureNotices) QueueFailureNotifications(ctx context.Context, sync *syncmodels.SecretSync, kind syncmodels.JobKind) error {
	return n.queue.Enqueue(ctx, queue.QueueAppConnectionSecretSync, queue.JobSecretSyncSendActionFailedNotifications,
		map[string]any{"secretSync": map[string]any{"id": sync.ID()}, "action": kind}, queue.JobOptions{
			JobID:    "secret-sync-" + sync.ID().String() + "-failed-notifications",
			Attempts: 5,
			Delay:    time.Minute,
			Backoff:  secretSyncRetry,
		})
}

func secretSyncRequeueDelay(failedToAcquireLockCount int) time.Duration {
	jitter := time.Duration(rand.Int64N(int64(secretSyncJitter)))
	if failedToAcquireLockCount == 0 {
		return jitter
	}
	return secretSyncRequeueAfter + jitter
}
