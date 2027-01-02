package kmiptest

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/kms/kmip/service"
	kmsmodels "github.com/infisical/api/internal/domain/platform/kmscore/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// The fakes below stand in for the services the KMIP service depends on.

type FakePermission struct {
	Denied  map[service.Action]bool
	NoProxy bool
	Asked   []service.Action
}

func (p *FakePermission) AssertKmip(_ context.Context, _ *auth.Identity, _ string, action service.Action) error {
	p.Asked = append(p.Asked, action)
	if p.Denied[action] {
		return errutil.Forbidden("denied %s", action)
	}
	return nil
}

func (p *FakePermission) AssertKmipProxy(context.Context, *auth.Identity) error {
	if p.NoProxy {
		return errutil.Forbidden("no proxy")
	}
	return nil
}

type FakeLicense struct{ Missing bool }

func (l *FakeLicense) HasKmip(context.Context, uuid.UUID) bool { return !l.Missing }

// xorCipher is reversible and changes every byte, so a test notices plaintext written to the store.
type xorCipher struct{}

func (xorCipher) Encrypt(plain []byte) ([]byte, error) {
	out := make([]byte, len(plain))
	for i, b := range plain {
		out[i] = b ^ 0x5a
	}
	return out, nil
}
func (c xorCipher) Decrypt(sealed []byte) ([]byte, error) { return c.Encrypt(sealed) }

type FakeCiphers struct{}

func (FakeCiphers) OrganizationCipher(context.Context, uuid.UUID) (service.Cipher, error) {
	return xorCipher{}, nil
}

type FakeKeys struct {
	Keys      map[uuid.UUID]*kmsmodels.KmsKeyDetails
	NameTaken bool
}

func (k *FakeKeys) Add(key *kmsmodels.KmsKeyDetails) *kmsmodels.KmsKeyDetails {
	if key.ID == uuid.Nil {
		key.ID = uuid.New()
	}
	if key.EncryptionAlgorithm == "" {
		key.EncryptionAlgorithm = "aes-256-gcm"
	}
	k.Keys[key.ID] = key
	return key
}

func (k *FakeKeys) Generate(_ context.Context, orgID uuid.UUID, projectID, algorithm string) (*kmsmodels.KmsKeyDetails, error) {
	return k.Add(&kmsmodels.KmsKeyDetails{OrgID: orgID, ProjectID: &projectID, Name: "generated", EncryptionAlgorithm: algorithm}), nil
}

func (k *FakeKeys) Import(_ context.Context, key service.ImportedKey) (*kmsmodels.KmsKeyDetails, error) {
	if k.NameTaken {
		return nil, service.ErrKeyNameTaken
	}
	return k.Add(&kmsmodels.KmsKeyDetails{
		OrgID: key.OrgID, ProjectID: &key.ProjectID, Name: key.Name, EncryptionAlgorithm: key.Algorithm, KmipMetadata: key.KmipMetadata,
	}), nil
}

func (k *FakeKeys) FindInProject(_ context.Context, projectID string, id uuid.UUID) (*kmsmodels.KmsKeyDetails, error) {
	key, ok := k.Keys[id]
	if !ok || key.ProjectID == nil || *key.ProjectID != projectID {
		return nil, nil //nolint:nilnil // absent key
	}
	return key, nil
}

func (k *FakeKeys) ListNonReserved(_ context.Context, projectID string) ([]*kmsmodels.KmsKeyDetails, error) {
	var out []*kmsmodels.KmsKeyDetails
	for _, key := range k.Keys {
		if key.ProjectID != nil && *key.ProjectID == projectID && !key.IsReserved {
			out = append(out, key)
		}
	}
	return out, nil
}

func (k *FakeKeys) KeyMaterial(context.Context, uuid.UUID) ([]byte, error) {
	return []byte("material"), nil
}

func (k *FakeKeys) Disable(_ context.Context, id uuid.UUID) (*kmsmodels.KmsKeyDetails, error) {
	k.Keys[id].IsDisabled = true
	return k.Keys[id], nil
}

func (k *FakeKeys) Delete(_ context.Context, id uuid.UUID) (bool, error) {
	if k.Keys[id].HasDeleteProtection {
		return false, nil
	}
	delete(k.Keys, id)
	return true, nil
}

type FakeMetrics struct{ Recorded []service.OperationMetric }

func (m *FakeMetrics) RecordKmipOperation(_ context.Context, metric service.OperationMetric) {
	m.Recorded = append(m.Recorded, metric)
}
func NewFakeKeys() *FakeKeys { return &FakeKeys{Keys: map[uuid.UUID]*kmsmodels.KmsKeyDetails{}} }
