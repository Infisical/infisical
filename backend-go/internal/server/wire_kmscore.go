package server

import (
	"context"
	"fmt"
	"os"
	"strconv"

	kmsclients "github.com/infisical/api/internal/domain/platform/kmscore/clients"
	kmshandler "github.com/infisical/api/internal/domain/platform/kmscore/handler"
	"github.com/infisical/api/internal/domain/platform/kmscore/models"
	kmsservice "github.com/infisical/api/internal/domain/platform/kmscore/service"
	kmsstore "github.com/infisical/api/internal/domain/platform/kmscore/store"
	"github.com/infisical/api/internal/platform/config"
	"github.com/infisical/api/internal/platform/egress"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/services/kms"
)

// Names other domains pass to Resolve for the KMS Core services.
const (
	// KmsCoreDataKeys resolves to *kmsservice.DataKeys: org and project data key ciphers.
	KmsCoreDataKeys = "platform/kmscore/datakeys"
	// KmsCoreKeys resolves to *kmsservice.KmsKeys: KMS key management and crypto operations.
	KmsCoreKeys = "platform/kmscore/keys"
	// KmsCoreRootKey resolves to *kmsservice.LoadedRootKey.
	KmsCoreRootKey = "platform/kmscore/rootkey"
	// KmsCoreRootKeys resolves to *kmsservice.RootKeys: root key use, and rotation of the encryption key wrapping it.
	KmsCoreRootKeys = "platform/kmscore/rootkeys"
	// KmsCoreExternalKms resolves to *kmsservice.ExternalKms: external KMS configurations, without permission checks.
	KmsCoreExternalKms = "platform/kmscore/externalkms"
)

func init() {
	var externalKmsHandler *kmshandler.Handler
	RegisterDomain(Domain{
		Name: "platform/kmscore",
		Build: func(ctx context.Context, w *Wiring) error {
			cfg := w.Infra.Config
			conn := pgtx.PoolConn(w.Infra.DB)
			stores := kmsservice.NewPostgresStores(conn)
			runner := pgtx.NewRunner(w.Infra.DB, kmsservice.NewPostgresStores)

			var hsm kmsservice.HSM
			// Infra.HSM holds a typed nil pointer when no HSM is configured, so the config decides.
			if cfg.IsHsmConfigured && w.Infra.HSM != nil {
				hsm = legacyHSM{w.Infra.HSM}
			}
			rootKeyEnv := kmsservice.RootKeyEnv{
				Keys:          models.EncryptionKeyEnv{EncryptionKey: cfg.EncryptionKey, RootEncryptionKey: cfg.RootEncryptionKey},
				HSMConfigured: cfg.IsHsmConfigured,
				FIPSEnabled:   cfg.FipsEnabled,
			}
			loaded, err := kmsservice.NewRootKeyLoader(w.Logger, &kmsservice.RootKeyLoaderDeps{
				Tx: runner, Stores: stores, HSM: hsm, Env: rootKeyEnv,
			}).Load(ctx)
			if err != nil {
				return fmt.Errorf("load KMS root key: %w", err)
			}

			providers := &kmsclients.Providers{
				Egress: egress.Policy{AllowInternal: cfg.AllowInternalIPConnections || cfg.NodeEnv == config.NodeEnvDevelopment},
				FIPS:   cfg.FipsEnabled,
			}
			external := kmsservice.NewExternalKeyCipher(providers)
			dataKeys := kmsservice.NewDataKeys(w.Logger, &kmsservice.DataKeyDeps{
				Tx: runner, Stores: stores, RootKey: loaded.RootKey, External: external,
				Cache: kmsstore.NewProjectDataKeyCache(w.Infra.KeyStore, w.Logger),
			})
			keys := kmsservice.NewKmsKeys(w.Logger, &kmsservice.KmsKeyDeps{Tx: runner, Stores: stores, RootKey: loaded.RootKey, External: external})
			externalKms := kmsservice.NewExternalKms(w.Logger, &kmsservice.ExternalKmsDeps{
				Tx: runner, Stores: stores, Providers: providers, DataKeys: dataKeys,
			})
			externalKmsHandler = kmshandler.New(
				kmsservice.NewExternalKmsAccess(&kmsservice.ExternalKmsAccessDeps{
					ExternalKms: externalKms, Stores: stores,
					Permission: orgKmsPermission{w.Services.Platform.Permission}, Plan: externalKmsPlan{w.Infra.License},
				}),
				kmsAudit{w.Services.Platform.AuditLog},
			)

			retentionDays, err := rootKeyRetentionDays()
			if err != nil {
				return err
			}
			rootKeys := kmsservice.NewRootKeys(w.Logger, &kmsservice.RootKeyDeps{
				Tx: runner, Stores: stores, RootKey: loaded.RootKey, Env: rootKeyEnv, HSM: hsm, RetentionDays: retentionDays,
			})

			Provide(w, KmsCoreRootKey, loaded)
			Provide(w, KmsCoreRootKeys, rootKeys)
			Provide(w, KmsCoreDataKeys, dataKeys)
			Provide(w, KmsCoreKeys, keys)
			Provide(w, KmsCoreExternalKms, externalKms)
			return nil
		},
		// The HSM connector routes are mounted by wire_hsmconnector.go.
		Mount: func(w *Wiring) { w.Router.Route("/api/v1/external-kms", externalKmsHandler.Register) },
	})
}

// legacyHSM adapts the PKCS#11 service in internal/ee/services/hsm.
// TODO(port): kms-core HSM client moves into the kmscore domain.
type legacyHSM struct{ hsm kms.HsmService }

func (h legacyHSM) IsConfigured(context.Context) (bool, error) { return h.hsm.IsActive(), nil }

// AssertEntitled always passes: cmd/infisical only starts the HSM service
// when the license allows it, and IsConfigured is false otherwise.
func (h legacyHSM) AssertEntitled() error { return nil }

func (h legacyHSM) RandomBytes(_ context.Context, length int) ([]byte, error) {
	return h.hsm.RandomBytes(length)
}
func (h legacyHSM) Wrap(_ context.Context, rootKey []byte) ([]byte, error) {
	return h.hsm.Encrypt(rootKey)
}
func (h legacyHSM) Unwrap(_ context.Context, wrapped []byte) ([]byte, error) {
	return h.hsm.Decrypt(wrapped)
}

// rootKeyRetentionDays reads KMS_ROOT_KEY_RETENTION_DAYS with the bounds the TS env schema enforces.
// TODO(port): platform config. Move to internal/platform/config once it carries this variable.
func rootKeyRetentionDays() (int, error) {
	raw := os.Getenv("KMS_ROOT_KEY_RETENTION_DAYS")
	if raw == "" {
		return 7, nil
	}
	days, err := strconv.Atoi(raw)
	if err != nil || days < 1 || days > 90 {
		return 0, fmt.Errorf("KMS_ROOT_KEY_RETENTION_DAYS must be a whole number between 1 and 90, got %q", raw)
	}
	return days, nil
}
