package server

import (
	"context"
	"fmt"

	"github.com/infisical/api/internal/domain/platform/kmscore/models"
	kmsservice "github.com/infisical/api/internal/domain/platform/kmscore/service"
	kmsstore "github.com/infisical/api/internal/domain/platform/kmscore/store"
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
)

func init() {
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
			loaded, err := kmsservice.NewRootKeyLoader(w.Logger, &kmsservice.RootKeyLoaderDeps{
				Tx: runner, Stores: stores, HSM: hsm,
				Env: kmsservice.RootKeyEnv{
					Keys:          models.EncryptionKeyEnv{EncryptionKey: cfg.EncryptionKey, RootEncryptionKey: cfg.RootEncryptionKey},
					HSMConfigured: cfg.IsHsmConfigured,
					FIPSEnabled:   cfg.FipsEnabled,
				},
			}).Load(ctx)
			if err != nil {
				return fmt.Errorf("load KMS root key: %w", err)
			}

			// TODO(port): kms-core external KMS. Until the AWS/GCP/Azure providers
			// are ported, External is nil and operations on an external key fail
			// with "External KMS keys require the Infisical enterprise edition."
			dataKeys := kmsservice.NewDataKeys(w.Logger, &kmsservice.DataKeyDeps{
				Tx: runner, Stores: stores, RootKey: loaded.RootKey,
				Cache: kmsstore.NewProjectDataKeyCache(w.Infra.KeyStore, w.Logger),
			})
			keys := kmsservice.NewKmsKeys(w.Logger, &kmsservice.KmsKeyDeps{Tx: runner, Stores: stores, RootKey: loaded.RootKey})

			Provide(w, KmsCoreRootKey, loaded)
			Provide(w, KmsCoreDataKeys, dataKeys)
			Provide(w, KmsCoreKeys, keys)
			return nil
		},
		// No Mount: the external KMS and HSM connector routes are not ported yet.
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
