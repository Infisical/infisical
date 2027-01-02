// Package cmektest holds in-memory stand-ins for what the CMEK service depends on.
package cmektest

import (
	"bytes"
	"context"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/kms/cmek/service"
	kmsmodels "github.com/infisical/api/internal/domain/platform/kmscore/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// FakeKeys is KMS Core in memory. Its "cryptography" is reversible tagging, enough to tell which
// key and version produced a value.
type FakeKeys struct {
	mu   sync.Mutex
	keys map[uuid.UUID]*kmsmodels.KmsKeyDetails
	// PublicKeyDER, when set, is what PublicKey returns for every key.
	PublicKeyDER []byte
}

func NewFakeKeys() *FakeKeys {
	return &FakeKeys{keys: map[uuid.UUID]*kmsmodels.KmsKeyDetails{}}
}

// Put stores a key as is, for tests that need a reserved, external or project-less key.
func (f *FakeKeys) Put(key *kmsmodels.KmsKeyDetails) *kmsmodels.KmsKeyDetails {
	f.mu.Lock()
	defer f.mu.Unlock()
	if key.ID == uuid.Nil {
		key.ID = uuid.New()
	}
	if key.Version == 0 {
		key.Version = 1
	}
	stored := *key
	f.keys[key.ID] = &stored
	return key
}

// Snapshot copies every stored key, so a test can assert a rejection changed nothing.
func (f *FakeKeys) Snapshot() map[uuid.UUID]kmsmodels.KmsKeyDetails {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make(map[uuid.UUID]kmsmodels.KmsKeyDetails, len(f.keys))
	for id, key := range f.keys {
		out[id] = *key
	}
	return out
}

func (f *FakeKeys) get(id uuid.UUID) *kmsmodels.KmsKeyDetails {
	f.mu.Lock()
	defer f.mu.Unlock()
	key := f.keys[id]
	if key == nil {
		return nil
	}
	cp := *key
	return &cp
}

func (f *FakeKeys) Find(_ context.Context, id uuid.UUID) (*kmsmodels.KmsKeyDetails, error) {
	return f.get(id), nil
}

func (f *FakeKeys) FindPublished(_ context.Context, id uuid.UUID) (*kmsmodels.KmsKeyDetails, error) {
	key := f.get(id)
	if key == nil || !key.IsPublicKeyPublished {
		return nil, nil //nolint:nilnil // a missing key is (nil, nil)
	}
	return key, nil
}

func (f *FakeKeys) sorted() []*kmsmodels.KmsKeyDetails {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]*kmsmodels.KmsKeyDetails, 0, len(f.keys))
	for _, key := range f.keys {
		cp := *key
		out = append(out, &cp)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

func (f *FakeKeys) FindByName(_ context.Context, projectID, name string) (*kmsmodels.KmsKeyDetails, error) {
	for _, key := range f.sorted() {
		if key.ProjectID != nil && *key.ProjectID == projectID && key.Name == name && !key.IsReserved {
			return key, nil
		}
	}
	return nil, nil //nolint:nilnil // a missing key is (nil, nil)
}

func (f *FakeKeys) FindNonReserved(_ context.Context, ids []uuid.UUID) ([]*kmsmodels.KmsKeyDetails, error) {
	var out []*kmsmodels.KmsKeyDetails
	for _, key := range f.sorted() {
		if slices.Contains(ids, key.ID) && !key.IsReserved {
			out = append(out, key)
		}
	}
	return out, nil
}

func (f *FakeKeys) ListProjectKeys(_ context.Context, query service.ListQuery) ([]*kmsmodels.KmsKeyDetails, int, error) {
	var matched []*kmsmodels.KmsKeyDetails
	for _, key := range f.sorted() {
		if key.ProjectID != nil && *key.ProjectID == query.ProjectID && !key.IsReserved && strings.Contains(key.Name, query.Search) {
			matched = append(matched, key)
		}
	}
	if query.Descending {
		slices.Reverse(matched)
	}
	total := len(matched)
	matched = matched[min(query.Offset, total):]
	if query.Limit > 0 && len(matched) > query.Limit {
		matched = matched[:query.Limit]
	}
	return matched, total, nil
}

func (f *FakeKeys) nameTaken(projectID, name string, except uuid.UUID) bool {
	for _, key := range f.keys {
		if key.ID != except && key.ProjectID != nil && *key.ProjectID == projectID && key.Name == name {
			return true
		}
	}
	return false
}

func (f *FakeKeys) insert(key service.NewKey) (*kmsmodels.KmsKeyDetails, error) {
	if err := kmsmodels.AssertAlgorithmFits(key.KeyUsage, key.Algorithm); err != nil {
		return nil, err
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.nameTaken(key.ProjectID, key.Name, uuid.Nil) {
		return nil, service.ErrKeyNameTaken
	}
	now := time.Now()
	projectID := key.ProjectID
	stored := &kmsmodels.KmsKeyDetails{
		ID: uuid.New(), Name: key.Name, Description: key.Description, OrgID: key.OrgID, ProjectID: &projectID,
		KeyUsage: key.KeyUsage, IsExportable: key.IsExportable, HasDeleteProtection: key.HasDeleteProtection,
		IsPublicKeyPublished: key.IsPublicKeyPublished, EncryptionAlgorithm: key.Algorithm, Version: 1,
		CreatedAt: now, UpdatedAt: now,
	}
	f.keys[stored.ID] = stored
	cp := *stored
	return &cp, nil
}

func (f *FakeKeys) Generate(_ context.Context, key service.NewKey) (*kmsmodels.KmsKeyDetails, error) {
	return f.insert(key)
}

func (f *FakeKeys) Import(_ context.Context, key service.NewKey) (*kmsmodels.KmsKeyDetails, error) {
	if len(key.Material) == 0 {
		return nil, errutil.BadRequest("Invalid key material")
	}
	return f.insert(key)
}

func (f *FakeKeys) Update(_ context.Context, id uuid.UUID, changes service.KeyChanges) (*kmsmodels.KmsKeyDetails, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	key := f.keys[id]
	if key == nil {
		return nil, errutil.NotFound("KMS with ID '%s' not found", id)
	}
	if changes.Name != nil {
		if f.nameTaken(*key.ProjectID, *changes.Name, id) {
			return nil, service.ErrKeyNameTaken
		}
		key.Name = *changes.Name
	}
	if changes.Description != nil {
		key.Description = changes.Description
	}
	if changes.IsDisabled != nil {
		key.IsDisabled = *changes.IsDisabled
	}
	if changes.HasDeleteProtection != nil {
		key.HasDeleteProtection = *changes.HasDeleteProtection
	}
	if changes.IsPublicKeyPublished != nil {
		key.IsPublicKeyPublished = *changes.IsPublicKeyPublished
	}
	cp := *key
	return &cp, nil
}

func (f *FakeKeys) Rotate(_ context.Context, id uuid.UUID) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	key := f.keys[id]
	if key == nil {
		return 0, errutil.NotFound("KMS with ID '%s' not found", id)
	}
	key.Version++
	return key.Version, nil
}

func (f *FakeKeys) Delete(_ context.Context, id uuid.UUID) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	key := f.keys[id]
	if key == nil {
		return false, errutil.NotFound("KMS with ID '%s' not found", id)
	}
	if key.HasDeleteProtection {
		return false, nil
	}
	delete(f.keys, id)
	return true, nil
}

func tag(kind string, id uuid.UUID) []byte { return []byte(kind + ":" + id.String() + ":") }

func (f *FakeKeys) Encrypt(_ context.Context, id uuid.UUID, plaintext []byte) ([]byte, error) {
	return append(tag("enc", id), plaintext...), nil
}

func (f *FakeKeys) Decrypt(_ context.Context, id uuid.UUID, ciphertext []byte) ([]byte, error) {
	plaintext, ok := bytes.CutPrefix(ciphertext, tag("enc", id))
	if !ok {
		return nil, kmsmodels.ErrCiphertextUndecryptable
	}
	return plaintext, nil
}

func (f *FakeKeys) PublicKey(_ context.Context, id uuid.UUID) ([]byte, error) {
	if f.PublicKeyDER != nil {
		return f.PublicKeyDER, nil
	}
	return tag("pub", id), nil
}

func (f *FakeKeys) KeyMaterial(_ context.Context, id uuid.UUID) ([]byte, error) {
	return tag("material", id), nil
}

func (f *FakeKeys) Sign(_ context.Context, id uuid.UUID, data []byte, algorithm kmsmodels.SigningAlgorithm, _ bool) ([]byte, error) {
	return append(tag("sig-"+string(algorithm), id), data...), nil
}

func (f *FakeKeys) Verify(ctx context.Context, id uuid.UUID, data, signature []byte, algorithm kmsmodels.SigningAlgorithm, isDigest bool) (bool, error) {
	want, _ := f.Sign(ctx, id, data, algorithm, isDigest)
	return bytes.Equal(want, signature), nil
}

func (f *FakeKeys) GenerateMac(_ context.Context, id uuid.UUID, data []byte) ([]byte, string, error) {
	return append(tag("mac", id), data...), f.get(id).EncryptionAlgorithm, nil
}

func (f *FakeKeys) VerifyMac(ctx context.Context, id uuid.UUID, data, mac []byte) (bool, string, error) {
	want, algorithm, _ := f.GenerateMac(ctx, id, data)
	return bytes.Equal(want, mac), algorithm, nil
}

func (f *FakeKeys) Encapsulate(_ context.Context, id uuid.UUID) ([]byte, []byte, string, error) {
	return tag("kem-ct", id), tag("kem-ss", id), f.get(id).EncryptionAlgorithm, nil
}

func (f *FakeKeys) Decapsulate(_ context.Context, id uuid.UUID, _ []byte) ([]byte, string, error) {
	return tag("kem-ss", id), f.get(id).EncryptionAlgorithm, nil
}

func (f *FakeKeys) WrapKey(_ context.Context, id uuid.UUID, plaintext []byte) ([]byte, string, error) {
	return append(tag("wrap", id), plaintext...), f.get(id).EncryptionAlgorithm, nil
}

func (f *FakeKeys) UnwrapKey(_ context.Context, id uuid.UUID, wrappedKey []byte) ([]byte, string, error) {
	plaintext, ok := bytes.CutPrefix(wrappedKey, tag("wrap", id))
	if !ok {
		return nil, "", kmsmodels.ErrWrappedKeyInvalid
	}
	return plaintext, f.get(id).EncryptionAlgorithm, nil
}

// Actions is an Ability granting exactly the listed actions.
type Actions []service.Action

func (a Actions) Can(action service.Action) bool { return slices.Contains(a, action) }

// AllActions is what a KMS project admin holds.
var AllActions = Actions{
	service.ActionRead, service.ActionCreate, service.ActionEdit, service.ActionDelete, service.ActionEncrypt,
	service.ActionDecrypt, service.ActionSign, service.ActionVerify, service.ActionGenerateMac, service.ActionVerifyMac,
	service.ActionEncapsulate, service.ActionDecapsulate, service.ActionRotate, service.ActionExportPrivateKey,
	service.ActionPublishPublicKey,
}

// FakePermission grants per project; a project without an entry refuses like a non-member.
type FakePermission struct {
	ByProject map[string]Actions
}

func (p *FakePermission) KmsPermission(_ context.Context, _ *auth.Identity, projectID string) (service.Ability, error) {
	actions, ok := p.ByProject[projectID]
	if !ok {
		return nil, errutil.Forbidden("You are not a member of this project").WithName("ProjectMembershipNotFound")
	}
	return actions, nil
}

// FakePlan says whether the organization's license includes PQC algorithms.
type FakePlan struct{ KmsPqc bool }

func (p FakePlan) HasKmsPqc(context.Context, uuid.UUID) (bool, error) { return p.KmsPqc, nil }

// FakeCache is an in-memory key-value cache that ignores expiry.
type FakeCache struct {
	mu    sync.Mutex
	Items map[string]string
}

func NewFakeCache() *FakeCache { return &FakeCache{Items: map[string]string{}} }

func (c *FakeCache) GetItem(_ context.Context, key string) (string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.Items[key], nil
}

func (c *FakeCache) SetItemWithExpiry(_ context.Context, key string, _ time.Duration, value string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.Items[key] = value
	return nil
}

func (c *FakeCache) DeleteItem(_ context.Context, key string) (int64, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(c.Items, key)
	return 1, nil
}
