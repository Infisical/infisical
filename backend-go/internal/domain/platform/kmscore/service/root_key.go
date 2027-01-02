package service

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"log/slog"
	"time"

	"github.com/infisical/api/internal/domain/platform/kmscore/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type RootKeyDeps struct {
	Tx pgtx.Runner[Stores]
	// Stores read outside a transaction. Root key state always reads the primary.
	Stores  Stores
	RootKey *models.RootKey
	Env     RootKeyEnv
	// HSM is nil without HSM support.
	HSM HSM
	// RetentionDays is KMS_ROOT_KEY_RETENTION_DAYS: how long a superseded
	// encryption key stays usable after a rotation.
	RetentionDays int
	Now           func() time.Time
}

// RootKeys is the instance root key in use, and the rotation of the
// encryption key that wraps it. Callers are instance admins; the admin routes
// authorize them.
type RootKeys struct {
	logger    *slog.Logger
	deps      RootKeyDeps
	wrappings *rootKeyWrappings
}

func NewRootKeys(logger *slog.Logger, deps *RootKeyDeps) *RootKeys {
	s := &RootKeys{logger: logger, deps: *deps, wrappings: newRootKeyWrappings(deps.Env, deps.HSM)}
	if s.deps.Now == nil {
		s.deps.Now = time.Now
	}
	return s
}

func (s *RootKeys) Encrypt(plainText []byte) ([]byte, error) {
	return s.deps.RootKey.Encrypt(plainText)
}
func (s *RootKeys) Decrypt(cipherText []byte) ([]byte, error) {
	return s.deps.RootKey.Decrypt(cipherText)
}
func (s *RootKeys) CookieSigningKey() (string, error) { return s.deps.RootKey.CookieSigningKey() }

type EncryptionStrategyOption struct {
	Enabled  bool
	Strategy models.RootKeyEncryptionStrategy
}

func (s *RootKeys) ListEncryptionStrategies(ctx context.Context) ([]EncryptionStrategyOption, error) {
	ring, err := s.readRing(ctx)
	if err != nil {
		return nil, err
	}
	active := ring.Active()
	if active == nil {
		return nil, errutil.NotFound("KMS root configuration not found").WithName("KmsRootConfig")
	}
	options := []EncryptionStrategyOption{}
	for _, strategy := range s.wrappings.offered() {
		options = append(options, EncryptionStrategyOption{
			Enabled: active.Strategy != nil && *active.Strategy == strategy, Strategy: strategy,
		})
	}
	return options, nil
}

// UpdateEncryptionStrategy rewraps the root key under the other strategy. The
// HSM call happens before the transaction; the transaction then refuses if the
// active row changed in between.
func (s *RootKeys) UpdateEncryptionStrategy(ctx context.Context, strategy models.RootKeyEncryptionStrategy) error {
	ring, err := s.readRing(ctx)
	if err != nil {
		return err
	}
	if err := ring.AssertNoRotationInProgress(); err != nil {
		return err
	}
	active, err := ring.RequireActive()
	if err != nil {
		return err
	}
	if active.Strategy != nil && *active.Strategy == strategy {
		return nil
	}
	target, err := s.wrappings.forStrategy(&strategy)
	if err != nil {
		return err
	}
	if err := target.assertSwitchTarget(); err != nil {
		return err
	}
	currentKekLabel := s.wrappings.currentKekLabel()
	if err := active.AssertWrittenWith(currentKekLabel); err != nil {
		return err
	}
	rootKey, err := s.wrappings.unwrap(ctx, active)
	if err != nil {
		return err
	}
	encryptedRootKey, err := target.wrap(ctx, rootKey)
	if err != nil {
		return err
	}

	return s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		ringNow, err := lockedRing(ctx, st)
		if err != nil {
			return err
		}
		if err := ringNow.AssertNoRotationInProgress(); err != nil {
			return err
		}
		activeNow, err := ringNow.RequireActive()
		if err != nil {
			return err
		}
		if err := activeNow.AssertWrappedAs(active.EncryptedRootKey); err != nil {
			return err
		}
		var kekName *string
		if strategy == models.RootKeyEncryptionStrategySoftware && currentKekLabel != nil && *currentKekLabel != "" {
			history, err := st.KekHistory.FindActiveByLabel(ctx, *currentKekLabel)
			if err != nil {
				return err
			}
			if history != nil {
				kekName = history.KekName
			}
		}
		activeNow.Rewrap(encryptedRootKey, strategy, currentKekLabel, kekName)
		return st.RootKeyConfigs.Save(ctx, activeNow)
	})
}

func (s *RootKeys) Status(ctx context.Context) (*models.RootKeyStatus, error) {
	ring, err := s.readRing(ctx)
	if err != nil {
		return nil, err
	}
	return ring.Status(s.deps.RetentionDays, s.wrappings.currentKekLabel())
}

// ListRotations pages through every encryption key this instance has run on, with the total.
func (s *RootKeys) ListRotations(ctx context.Context, offset, limit int) ([]*models.KekHistoryEntry, int, error) {
	entries, err := s.deps.Stores.KekHistory.FindPage(ctx, offset, limit)
	if err != nil {
		return nil, 0, err
	}
	total, err := s.deps.Stores.KekHistory.Count(ctx)
	if err != nil {
		return nil, 0, err
	}
	return entries, total, nil
}

// StagedRotation is a new encryption key waiting for a restart. Key is shown
// to the operator once and never stored.
type StagedRotation struct {
	Label string
	Name  *string
	Key   string
	// RemovesExpiringKey is the retained key that applying this rotation drops, if any.
	RemovesExpiringKey *models.RootKeyConfig
}

// StageRotation generates a new encryption key and stores the root key wrapped
// under it. It takes effect when an instance restarts with the new key.
func (s *RootKeys) StageRotation(ctx context.Context, replaceStaged bool, name *string) (*StagedRotation, error) {
	name, err := models.NormalizeKekName(name)
	if err != nil {
		return nil, err
	}
	ringBefore, err := s.readRing(ctx)
	if err != nil {
		return nil, err
	}
	if err := ringBefore.AssertCanStage(replaceStaged); err != nil {
		return nil, err
	}

	var staged *StagedRotation
	var row *models.RootKeyConfig
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		ring, err := lockedRing(ctx, st)
		if err != nil {
			return err
		}
		if err := ring.AssertCanStage(replaceStaged); err != nil {
			return err
		}
		if err := ring.AssertStagedNotApplied(ringBefore); err != nil {
			return err
		}
		if ring.Staged() != nil {
			if err := st.RootKeyConfigs.DeleteAllStaged(ctx); err != nil {
				return err
			}
		}
		raw := make([]byte, 32)
		if _, err := rand.Read(raw); err != nil {
			return errutil.InternalServer("Failed to generate an encryption key").WithErrf("rand.Read: %w", err)
		}
		key := base64.StdEncoding.EncodeToString(raw)
		kek, err := models.InstanceEncryptionKeyFromRotationValue(key)
		if err != nil {
			return err
		}
		encryptedRootKey, err := kek.WrapRootKey(s.deps.RootKey)
		if err != nil {
			return err
		}
		row, err = models.StageRootKeyConfig(encryptedRootKey, kek.Label(), name)
		if err != nil {
			return err
		}
		if err := st.RootKeyConfigs.Insert(ctx, row); err != nil {
			return err
		}
		staged = &StagedRotation{Label: kek.Label(), Name: row.KekName, Key: key, RemovesExpiringKey: ring.Retained()}
		return nil
	})
	if err != nil {
		return nil, err
	}
	s.logger.InfoContext(ctx, "Encryption key rotation staged", "rotationId", row.ID, "label", staged.Label)
	return staged, nil
}

// RenameKey sets the operator's name for an encryption key, on its history
// entry and on every wrapping written with it.
func (s *RootKeys) RenameKey(ctx context.Context, label string, name *string) (*string, error) {
	name, err := models.NormalizeKekName(name)
	if err != nil {
		return nil, err
	}
	currentKekLabel := s.wrappings.currentKekLabel()
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if err := st.Locks.RootKey(ctx); err != nil {
			return err
		}
		all, err := st.RootKeyConfigs.FindAll(ctx)
		if err != nil {
			return err
		}
		var configs []*models.RootKeyConfig
		for _, config := range all {
			// An active row written before labels existed belongs to the key this instance runs on.
			unlabelledCurrent := config.IsActive() && config.Strategy != nil && *config.Strategy == models.RootKeyEncryptionStrategySoftware &&
				(config.KekLabel == nil || *config.KekLabel == "") && currentKekLabel != nil && label == *currentKekLabel
			if (config.KekLabel != nil && *config.KekLabel == label) || unlabelledCurrent {
				configs = append(configs, config)
			}
		}
		renamed, err := st.KekHistory.UpdateNameByLabel(ctx, label, name)
		if err != nil {
			return err
		}
		if len(configs) == 0 && renamed == 0 {
			return errutil.NotFound("Encryption key with label '%s' not found.", label)
		}
		for _, config := range configs {
			config.LabelWith(&label)
			if err := config.Rename(name); err != nil {
				return err
			}
			if err := st.RootKeyConfigs.Save(ctx, config); err != nil {
				return err
			}
		}
		return nil
	})
	return name, err
}

// DiscardStagedKey drops a rotation no instance has restarted on yet.
func (s *RootKeys) DiscardStagedKey(ctx context.Context, label string) error {
	return s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		ring, err := lockedRing(ctx, st)
		if err != nil {
			return err
		}
		staged := ring.Staged()
		if staged == nil {
			return errutil.NotFound("There is no staged encryption key to discard.")
		}
		if err := staged.AssertNamed(label); err != nil {
			return err
		}
		deleted, err := st.RootKeyConfigs.Delete(ctx, staged.ID)
		if err != nil {
			return err
		}
		if !deleted {
			return errutil.Conflict("The key was applied by a running instance while this request was in flight, so it could not be discarded. There is no rollback once a rotation takes effect.")
		}
		s.logger.InfoContext(ctx, "Encryption key rotation discarded", "rotationId", staged.ID, "label", labelOrUnknown(staged))
		return nil
	})
}

// RemoveExpiringKey ends a rotation early by deleting the previous key's
// wrapping. force removes it even though an instance recently started on it.
func (s *RootKeys) RemoveExpiringKey(ctx context.Context, label string, force bool) error {
	return s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		ring, err := lockedRing(ctx, st)
		if err != nil {
			return err
		}
		retained := ring.Retained()
		if retained == nil {
			return errutil.NotFound("There is no previous encryption key to remove.")
		}
		if err := retained.AssertNamed(label); err != nil {
			return err
		}
		now := s.deps.Now()
		forced, err := retained.AssertRemovable(now, force)
		if err != nil {
			return err
		}
		if forced {
			s.logger.WarnContext(ctx, "Removing an encryption key an instance recently started on, forced by the caller",
				"retainedKeyId", retained.ID, "lastResolvedAt", retained.LastResolvedAt)
		}
		removed, err := removeRootKeyConfig(ctx, st, retained, now)
		if err != nil {
			return err
		}
		if !removed {
			return errutil.Conflict("The previous encryption key was already removed while this request was in flight.")
		}
		s.logger.InfoContext(ctx, "Encryption key rotation completed, previous key removed", "retainedKeyId", retained.ID, "label", labelOrUnknown(retained))
		return nil
	})
}

// RemoveInactiveKeys is the daily cleanup: it discards a staged key nobody
// applied and removes superseded keys past the retention window. Each row is
// re-checked under the lock, since a boot may have promoted or resolved it.
func (s *RootKeys) RemoveInactiveKeys(ctx context.Context) error {
	ring, err := s.readRing(ctx)
	if err != nil {
		return err
	}
	now := s.deps.Now()

	if staged := ring.Staged(); staged != nil && staged.IsAbandoned(now) {
		removed, err := s.removeIf(ctx, staged, func(current *models.RootKeyConfig) bool { return current.IsStaged() },
			func(ctx context.Context, st Stores, current *models.RootKeyConfig) (bool, error) {
				return st.RootKeyConfigs.Delete(ctx, current.ID)
			})
		if err != nil {
			return err
		}
		if removed {
			s.logger.InfoContext(ctx, "Discarded an encryption key rotation that was never applied", "rotationId", staged.ID, "label", labelOrUnknown(staged))
		}
	}

	for _, row := range ring.RetainedNewestFirst() {
		if !row.IsRemovalDue(now, s.deps.RetentionDays) {
			if row.LastResolvedAt != nil {
				s.logger.InfoContext(ctx, "Keeping the previous encryption key: an instance started on it",
					"retainedKeyId", row.ID, "lastResolvedAt", row.LastResolvedAt)
			}
			continue
		}
		removed, err := s.removeIf(ctx, row,
			func(current *models.RootKeyConfig) bool {
				return current.IsRetained() && current.IsRemovalDue(s.deps.Now(), s.deps.RetentionDays)
			},
			func(ctx context.Context, st Stores, current *models.RootKeyConfig) (bool, error) {
				return removeRootKeyConfig(ctx, st, current, s.deps.Now())
			})
		if err != nil {
			return err
		}
		if removed {
			s.logger.InfoContext(ctx, "Removed a superseded encryption key", "retainedKeyId", row.ID, "label", labelOrUnknown(row))
		}
	}
	return nil
}

// removeIf removes a row under the root key lock when it still qualifies.
func (s *RootKeys) removeIf(
	ctx context.Context, row *models.RootKeyConfig, stillQualifies func(*models.RootKeyConfig) bool,
	remove func(context.Context, Stores, *models.RootKeyConfig) (bool, error),
) (bool, error) {
	var removed bool
	err := s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if err := st.Locks.RootKey(ctx); err != nil {
			return err
		}
		current, err := st.RootKeyConfigs.FindByID(ctx, row.ID)
		if err != nil || current == nil || !stillQualifies(current) {
			return err
		}
		removed, err = remove(ctx, st, current)
		return err
	})
	return removed, err
}

func (s *RootKeys) readRing(ctx context.Context) (*models.RootKeyRing, error) {
	configs, err := s.deps.Stores.RootKeyConfigs.FindAll(ctx)
	if err != nil {
		return nil, err
	}
	return models.NewRootKeyRing(configs), nil
}

// lockedRing takes the root key lock and reads the ring behind it.
func lockedRing(ctx context.Context, st Stores) (*models.RootKeyRing, error) {
	if err := st.Locks.RootKey(ctx); err != nil {
		return nil, err
	}
	configs, err := st.RootKeyConfigs.FindAll(ctx)
	if err != nil {
		return nil, err
	}
	return models.NewRootKeyRing(configs), nil
}

func labelOrUnknown(config *models.RootKeyConfig) string {
	if config.KekLabel == nil {
		return "unknown"
	}
	return *config.KekLabel
}
