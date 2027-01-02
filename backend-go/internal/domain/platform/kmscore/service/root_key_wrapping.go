package service

import (
	"context"

	"github.com/infisical/api/internal/domain/platform/kmscore/models"
	"github.com/infisical/api/internal/platform/errutil"
)

// HSM is what the root key needs from a hardware security module. It is nil
// when the build or the instance has no HSM support.
type HSM interface {
	// IsConfigured reports whether an HSM is configured and passes its self-test.
	IsConfigured(ctx context.Context) (bool, error)
	// AssertEntitled refuses with the license message when the instance may not use an HSM.
	AssertEntitled() error
	RandomBytes(ctx context.Context, length int) ([]byte, error)
	Wrap(ctx context.Context, rootKey []byte) ([]byte, error)
	Unwrap(ctx context.Context, wrapped []byte) ([]byte, error)
}

// rootKeyWrapping protects the root key at rest, with the instance encryption key or an HSM.
type rootKeyWrapping interface {
	generate(ctx context.Context) (*models.RootKey, error)
	wrap(ctx context.Context, rootKey *models.RootKey) ([]byte, error)
	unwrap(ctx context.Context, encryptedRootKey []byte) (*models.RootKey, error)
	assertCanBoot() error
	assertSwitchTarget() error
}

type softwareWrapping struct {
	env         models.EncryptionKeyEnv
	fipsEnabled bool
}

func (w softwareWrapping) generate(context.Context) (*models.RootKey, error) {
	return models.GenerateRootKey()
}

func (w softwareWrapping) wrap(_ context.Context, rootKey *models.RootKey) ([]byte, error) {
	key, err := models.InstanceEncryptionKeyFromEnv(w.env)
	if err != nil {
		return nil, err
	}
	return key.WrapRootKey(rootKey)
}

func (w softwareWrapping) unwrap(_ context.Context, encryptedRootKey []byte) (*models.RootKey, error) {
	key, err := models.InstanceEncryptionKeyFromEnv(w.env)
	if err != nil {
		return nil, err
	}
	return key.UnwrapRootKey(encryptedRootKey)
}

func (w softwareWrapping) assertCanBoot() error {
	return models.AssertEncryptionKeyConfigured(w.env, w.fipsEnabled)
}

func (w softwareWrapping) assertSwitchTarget() error {
	return models.AssertEncryptionKeyConfiguredForSwitch(w.env)
}

type hsmWrapping struct {
	hsm HSM
}

func (w hsmWrapping) require() (HSM, error) {
	if w.hsm == nil {
		return nil, errutil.BadRequest("The root key is wrapped with an HSM, which requires the Infisical enterprise edition.")
	}
	return w.hsm, nil
}

func (w hsmWrapping) ready(ctx context.Context, action string) (HSM, error) {
	hsm, err := w.require()
	if err != nil {
		return nil, err
	}
	configured, err := hsm.IsConfigured(ctx)
	if err != nil {
		return nil, err
	}
	if !configured {
		return nil, errutil.BadRequest("Unable to %s root KMS key. HSM service is inactive. Did you configure the HSM?", action)
	}
	return hsm, nil
}

func (w hsmWrapping) generate(ctx context.Context) (*models.RootKey, error) {
	hsm, err := w.require()
	if err != nil {
		return nil, err
	}
	random, err := hsm.RandomBytes(ctx, 32)
	if err != nil {
		return nil, err
	}
	return models.RootKeyFromBytes(random), nil
}

func (w hsmWrapping) wrap(ctx context.Context, rootKey *models.RootKey) ([]byte, error) {
	hsm, err := w.ready(ctx, "encrypt")
	if err != nil {
		return nil, err
	}
	return hsm.Wrap(ctx, rootKey.ExportForWrapping())
}

func (w hsmWrapping) unwrap(ctx context.Context, encryptedRootKey []byte) (*models.RootKey, error) {
	hsm, err := w.ready(ctx, "decrypt")
	if err != nil {
		return nil, err
	}
	plain, err := hsm.Unwrap(ctx, encryptedRootKey)
	if err != nil {
		return nil, err
	}
	return models.RootKeyFromBytes(plain), nil
}

func (w hsmWrapping) assertCanBoot() error {
	hsm, err := w.require()
	if err != nil {
		return err
	}
	return hsm.AssertEntitled()
}

func (w hsmWrapping) assertSwitchTarget() error { return w.assertCanBoot() }

// RootKeyEnv is the configuration that decides how the root key is wrapped.
type RootKeyEnv struct {
	Keys models.EncryptionKeyEnv
	// HSMConfigured is true when the HSM environment variables are set.
	HSMConfigured bool
	FIPSEnabled   bool
}

// rootKeyWrappings picks the wrapping for a strategy.
type rootKeyWrappings struct {
	env      RootKeyEnv
	software softwareWrapping
	hsm      hsmWrapping
}

func newRootKeyWrappings(env RootKeyEnv, hsm HSM) *rootKeyWrappings {
	return &rootKeyWrappings{
		env:      env,
		software: softwareWrapping{env: env.Keys, fipsEnabled: env.FIPSEnabled},
		hsm:      hsmWrapping{hsm: hsm},
	}
}

// currentKekLabel is nil when no usable instance encryption key is configured.
func (w *rootKeyWrappings) currentKekLabel() *string {
	key, err := models.InstanceEncryptionKeyFromEnv(w.env.Keys)
	if err != nil {
		return nil
	}
	label := key.Label()
	return &label
}

func (w *rootKeyWrappings) forStrategy(strategy *models.RootKeyEncryptionStrategy) (rootKeyWrapping, error) {
	if strategy != nil {
		switch *strategy {
		case models.RootKeyEncryptionStrategySoftware:
			return w.software, nil
		case models.RootKeyEncryptionStrategyHSM:
			return w.hsm, nil
		}
		return nil, errutil.BadRequest("Invalid root key encryption strategy: %s", string(*strategy))
	}
	return nil, errutil.BadRequest("Invalid root key encryption strategy: null")
}

func (w *rootKeyWrappings) unwrap(ctx context.Context, config *models.RootKeyConfig) (*models.RootKey, error) {
	wrapping, err := w.forStrategy(config.Strategy)
	if err != nil {
		return nil, err
	}
	return wrapping.unwrap(ctx, config.EncryptedRootKey)
}

func (w *rootKeyWrappings) isHSMConfigured(ctx context.Context) (bool, error) {
	if w.hsm.hsm == nil {
		return false, nil
	}
	return w.hsm.hsm.IsConfigured(ctx)
}

// offered lists the strategies this instance could switch to.
func (w *rootKeyWrappings) offered() []models.RootKeyEncryptionStrategy {
	var offered []models.RootKeyEncryptionStrategy
	if w.env.Keys.RootEncryptionKey != "" || w.env.Keys.EncryptionKey != "" {
		offered = append(offered, models.RootKeyEncryptionStrategySoftware)
	}
	if w.env.HSMConfigured {
		offered = append(offered, models.RootKeyEncryptionStrategyHSM)
	}
	return offered
}
