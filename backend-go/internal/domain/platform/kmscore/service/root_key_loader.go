package service

import (
	"context"
	"log/slog"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/kmscore/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// RootKeyLoaderDeps are the dependencies of RootKeyLoader.
type RootKeyLoaderDeps struct {
	Tx pgtx.Runner[Stores]
	// Stores read outside a transaction. Root key state always reads the primary.
	Stores Stores
	Env    RootKeyEnv
	// HSM is nil without HSM support.
	HSM HSM
	// OriginalEnv is the encryption key env before the FIPS relabel, nil when nothing was relabelled.
	OriginalEnv *models.LegacyKeySnapshot
	// SkipRotationState is for migrations and scripts: only the root key is
	// loaded, and no rotation bookkeeping is written.
	SkipRotationState bool
	Now               func() time.Time
}

// RootKeyLoader resolves the root key at boot, creating it on a new instance.
type RootKeyLoader struct {
	logger    *slog.Logger
	deps      *RootKeyLoaderDeps
	wrappings *rootKeyWrappings
}

func NewRootKeyLoader(logger *slog.Logger, deps *RootKeyLoaderDeps) *RootKeyLoader {
	if deps.Now == nil {
		deps.Now = time.Now
	}
	return &RootKeyLoader{logger: logger, deps: deps, wrappings: newRootKeyWrappings(deps.Env, deps.HSM)}
}

// LoadedRootKey is what boot hands to the services.
type LoadedRootKey struct {
	RootKey *models.RootKey
	// LegacyKeys is the env key material the pre-KMS encryption tier decrypts
	// with, nil when the instance never had any or rotation state is skipped.
	LegacyKeys *models.LegacyKeyMaterial
}

// Load returns the root key, unwrapped with the instance encryption key or the HSM.
func (l *RootKeyLoader) Load(ctx context.Context) (*LoadedRootKey, error) {
	// A failed read is treated as "no config yet": on a database without the
	// table the ring read below reports the real error.
	active, _ := l.deps.Stores.RootKeyConfigs.FindByID(ctx, models.RootConfigID)
	hsmConfigured, err := l.wrappings.isHSMConfigured(ctx)
	if err != nil {
		return nil, err
	}
	switch {
	case active != nil && active.Strategy != nil:
		wrapping, err := l.wrappings.forStrategy(active.Strategy)
		if err != nil {
			return nil, err
		}
		if err := wrapping.assertCanBoot(); err != nil {
			return nil, err
		}
	case !hsmConfigured:
		if err := l.wrappings.software.assertCanBoot(); err != nil {
			return nil, err
		}
	}

	rootKey, err := l.resolve(ctx, hsmConfigured)
	if err != nil {
		return nil, err
	}
	l.logger.InfoContext(ctx, "KMS: Loading ROOT Key into Memory.")
	loaded := &LoadedRootKey{RootKey: rootKey}
	if l.deps.SkipRotationState {
		return loaded, nil
	}
	if loaded.LegacyKeys, err = l.ensureLegacyKeyMaterial(ctx, rootKey); err != nil {
		return nil, err
	}
	l.ensureKekHistory(ctx)
	return loaded, nil
}

func (l *RootKeyLoader) resolve(ctx context.Context, hsmConfigured bool) (*models.RootKey, error) {
	configs, err := l.deps.Stores.RootKeyConfigs.FindAll(ctx)
	if err != nil {
		return nil, err
	}
	ring := models.NewRootKeyRing(configs)
	if ring.IsEmpty() {
		config, err := l.bootstrap(ctx, hsmConfigured)
		if err != nil {
			return nil, err
		}
		return l.wrappings.unwrap(ctx, config)
	}

	var firstErr error
	for _, row := range ring.ResolutionOrder() {
		rootKey, err := l.wrappings.unwrap(ctx, row)
		if err == nil {
			if !l.deps.SkipRotationState {
				if err := l.recordResolution(ctx, row); err != nil {
					return nil, err
				}
			}
			return rootKey, nil
		}
		// An HSM that refuses is an outage, not a wrong key: trying the other rows would hide it.
		if row.Strategy != nil && *row.Strategy == models.RootKeyEncryptionStrategyHSM {
			return nil, err
		}
		if firstErr == nil {
			firstErr = err
		}
	}

	label := "unknown"
	if current := l.wrappings.currentKekLabel(); current != nil {
		label = *current
	}
	var known []string
	if history, err := l.deps.Stores.KekHistory.FindPage(ctx, 0, 5); err == nil {
		for _, entry := range history {
			if entry.KekName != nil && *entry.KekName != "" {
				known = append(known, *entry.KekName+" ("+entry.KekLabel+")")
			} else {
				known = append(known, entry.KekLabel)
			}
		}
	}
	l.logger.ErrorContext(ctx, "KMS: No stored root key could be decrypted with the configured encryption key", slog.Any("err", firstErr))
	hint := "Set the encryption key this database was created with and restart."
	if len(known) > 0 {
		hint = "This database was last written with encryption key label(s): " + strings.Join(known, ", ") + ". Set the matching key and restart."
	}
	return nil, errutil.InternalServer("The configured encryption key (label %s) does not decrypt this database's root key. %s", label, hint).
		WithErrf("kmscore.RootKeyLoader.resolve: %w", firstErr)
}

func (l *RootKeyLoader) bootstrap(ctx context.Context, hsmConfigured bool) (*models.RootKeyConfig, error) {
	strategy, name := models.RootKeyEncryptionStrategySoftware, "software"
	if hsmConfigured {
		strategy, name = models.RootKeyEncryptionStrategyHSM, "HSM"
	}
	l.logger.InfoContext(ctx, "KMS: Generating new ROOT Key with "+name+" encryption")
	wrapping, err := l.wrappings.forStrategy(&strategy)
	if err != nil {
		return nil, err
	}
	// The HSM is called before the transaction, never inside it.
	rootKey, err := wrapping.generate(ctx)
	if err != nil {
		return nil, err
	}
	encryptedRootKey, err := wrapping.wrap(ctx, rootKey)
	if err != nil {
		l.logger.ErrorContext(ctx, "KMS: Failed to encrypt ROOT Key", slog.Bool("hsmEnabled", hsmConfigured), slog.String("encryptionStrategy", string(strategy)))
		return nil, err
	}

	var config *models.RootKeyConfig
	err = l.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if err := st.Locks.RootKey(ctx); err != nil {
			return err
		}
		// Another instance booting at the same time may have created it first; its key wins.
		existing, err := st.RootKeyConfigs.FindByID(ctx, models.RootConfigID)
		if err != nil {
			return err
		}
		if existing != nil {
			config = existing
			return nil
		}
		config = models.BootstrapRootKeyConfig(encryptedRootKey, strategy, !l.deps.SkipRotationState, l.wrappings.currentKekLabel())
		return st.RootKeyConfigs.Insert(ctx, config)
	})
	return config, err
}

func (l *RootKeyLoader) recordResolution(ctx context.Context, row *models.RootKeyConfig) error {
	label := l.wrappings.currentKekLabel()
	logLabel := "hsm"
	if label != nil {
		logLabel = *label
	}
	if row.IsStaged() {
		promoted, err := l.promote(ctx, row.ID, label)
		if err != nil {
			return err
		}
		if promoted {
			l.logger.InfoContext(ctx, "KMS: Promoted staged encryption key rotation", slog.String("label", logLabel), slog.String("rotationId", row.ID.String()))
		}
	}
	if row.KekLabel == nil && label != nil {
		if err := l.updateRow(ctx, row.ID, func(current *models.RootKeyConfig) bool { return current.LabelWith(label) }); err != nil {
			l.logger.WarnContext(ctx, "KMS: Failed to label a root key row", slog.Any("err", err))
		}
	}
	if row.SupersededAt != nil {
		now := l.deps.Now()
		if err := l.updateRow(ctx, row.ID, func(current *models.RootKeyConfig) bool { return current.RecordResolution(now) }); err != nil {
			l.logger.WarnContext(ctx, "KMS: Failed to record use of a superseded root key", slog.Any("err", err))
		}
		l.logger.WarnContext(ctx, "KMS: This instance started on a superseded encryption key. Roll it onto the current key before the previous one is removed.",
			slog.String("rootConfigId", row.ID.String()), slog.String("label", logLabel))
	}
	return nil
}

// promote makes the staged wrapping this instance booted on the active one.
// It reports false when another instance already did.
func (l *RootKeyLoader) promote(ctx context.Context, stagedID uuid.UUID, label *string) (bool, error) {
	promoted := false
	err := l.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if err := st.Locks.RootKey(ctx); err != nil {
			return err
		}
		now := l.deps.Now()
		configs, err := st.RootKeyConfigs.FindAll(ctx)
		if err != nil {
			return err
		}
		promotion, err := models.NewRootKeyRing(configs).Promote(stagedID, label, now)
		if err != nil || promotion == nil {
			return err
		}
		if err := st.RootKeyConfigs.Insert(ctx, promotion.Retained); err != nil {
			return err
		}
		if err := st.RootKeyConfigs.Save(ctx, promotion.Active); err != nil {
			return err
		}
		if err := st.RootKeyConfigs.DeleteAllStaged(ctx); err != nil {
			return err
		}
		previous, err := st.KekHistory.FindCurrent(ctx)
		if err != nil {
			return err
		}
		if previous != nil {
			previous.Supersede(now)
			if err := st.KekHistory.Save(ctx, previous); err != nil {
				return err
			}
		}
		if active := promotion.Active; active.KekLabel != nil && *active.KekLabel != "" {
			entry, err := models.NewKekHistoryEntry(*active.KekLabel, active.KekName, now)
			if err != nil {
				return err
			}
			if err := st.KekHistory.Insert(ctx, entry); err != nil {
				return err
			}
		}
		for _, stale := range promotion.Superseded {
			if _, err := removeRootKeyConfig(ctx, st, stale, now); err != nil {
				return err
			}
			staleLabel := "unknown"
			if stale.KekLabel != nil {
				staleLabel = *stale.KekLabel
			}
			l.logger.InfoContext(ctx, "KMS: Removed a key superseded by an earlier rotation",
				slog.String("rootConfigId", stale.ID.String()), slog.String("label", staleLabel))
		}
		promoted = true
		return nil
	})
	return promoted && err == nil, err
}

// removeRootKeyConfig deletes a wrapping and retires its history entry. It
// reports false when the row was already gone.
func removeRootKeyConfig(ctx context.Context, st Stores, row *models.RootKeyConfig, now time.Time) (bool, error) {
	deleted, err := st.RootKeyConfigs.Delete(ctx, row.ID)
	if err != nil || !deleted {
		return false, err
	}
	if row.KekLabel == nil || *row.KekLabel == "" {
		return true, nil
	}
	entry, err := st.KekHistory.FindActiveByLabel(ctx, *row.KekLabel)
	if err != nil || entry == nil {
		return true, err
	}
	entry.Retire(now)
	return true, st.KekHistory.Save(ctx, entry)
}

// updateRow re-reads the row under the root key lock, so boot bookkeeping
// never writes back a row a concurrent rotation changed.
func (l *RootKeyLoader) updateRow(ctx context.Context, id uuid.UUID, change func(*models.RootKeyConfig) bool) error {
	return l.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if err := st.Locks.RootKey(ctx); err != nil {
			return err
		}
		row, err := st.RootKeyConfigs.FindByID(ctx, id)
		if err != nil || row == nil || !change(row) {
			return err
		}
		return st.RootKeyConfigs.Save(ctx, row)
	})
}

// ensureLegacyKeyMaterial snapshots the env keys on first boot, so a later
// encryption key rotation cannot strand rows the pre-KMS tier encrypted.
func (l *RootKeyLoader) ensureLegacyKeyMaterial(ctx context.Context, rootKey *models.RootKey) (*models.LegacyKeyMaterial, error) {
	existing, err := l.deps.Stores.LegacyKeys.Find(ctx)
	if err != nil {
		return nil, err
	}
	if existing != nil {
		return existing.Open(rootKey)
	}
	material := models.LegacyKeyMaterialFromEnv(
		models.LegacyKeySnapshot{EncryptionKey: l.deps.Env.Keys.EncryptionKey, RootEncryptionKey: l.deps.Env.Keys.RootEncryptionKey},
		l.deps.OriginalEnv,
	)
	if material == nil {
		return nil, nil //nolint:nilnil // an instance without env keys has no legacy material
	}
	snapshot, err := models.NewLegacyEncryptionKey(material, rootKey)
	if err != nil {
		return nil, err
	}
	err = l.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if err := st.Locks.RootKey(ctx); err != nil {
			return err
		}
		current, err := st.LegacyKeys.Find(ctx)
		if err != nil || current != nil {
			return err
		}
		return st.LegacyKeys.Insert(ctx, snapshot)
	})
	if err != nil {
		return nil, err
	}
	// Another instance may have written its snapshot first; every instance must use the stored one.
	seeded, err := l.deps.Stores.LegacyKeys.Find(ctx)
	if err != nil {
		return nil, err
	}
	if seeded == nil {
		return material, nil
	}
	return seeded.Open(rootKey)
}

// ensureKekHistory records the encryption key an instance older than the
// history table runs on. A failure only leaves the history empty.
func (l *RootKeyLoader) ensureKekHistory(ctx context.Context) {
	label := l.wrappings.currentKekLabel()
	if label == nil {
		return
	}
	err := func() error {
		current, err := l.deps.Stores.KekHistory.FindCurrent(ctx)
		if err != nil || current != nil {
			return err
		}
		active, err := l.deps.Stores.RootKeyConfigs.FindByID(ctx, models.RootConfigID)
		if err != nil {
			return err
		}
		activatedAt := l.deps.Now()
		var name *string
		if active != nil {
			name = active.KekName
			if active.ActivatedAt != nil {
				activatedAt = *active.ActivatedAt
			} else if !active.CreatedAt.IsZero() {
				activatedAt = active.CreatedAt
			}
		}
		entry, err := models.NewKekHistoryEntry(*label, name, activatedAt)
		if err != nil {
			return err
		}
		return l.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
			if err := st.Locks.RootKey(ctx); err != nil {
				return err
			}
			current, err := st.KekHistory.FindCurrent(ctx)
			if err != nil || current != nil {
				return err
			}
			return st.KekHistory.Insert(ctx, entry)
		})
	}()
	if err != nil {
		l.logger.WarnContext(ctx, "KMS: Failed to record initial encryption key history entry", slog.Any("err", err))
	}
}
