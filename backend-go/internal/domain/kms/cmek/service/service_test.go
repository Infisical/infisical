package service_test

import (
	"context"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/kms/cmek/service"
	cmektest "github.com/infisical/api/internal/domain/kms/cmek/testing"
	kmsmodels "github.com/infisical/api/internal/domain/platform/kmscore/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

const projectID = "project-1"

type fixture struct {
	svc   *service.Service
	keys  *cmektest.FakeKeys
	perm  *cmektest.FakePermission
	cache *cmektest.FakeCache
	actor *auth.Identity
}

func newFixture(t *testing.T, actions cmektest.Actions, pqc bool) *fixture {
	t.Helper()
	f := &fixture{
		keys:  cmektest.NewFakeKeys(),
		perm:  &cmektest.FakePermission{ByProject: map[string]cmektest.Actions{projectID: actions}},
		cache: cmektest.NewFakeCache(),
		actor: &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()},
	}
	f.svc = service.New(context.Background(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Reader: f.keys, Writer: f.keys, Crypto: f.keys, Permission: f.perm, Plan: cmektest.FakePlan{KmsPqc: pqc},
		JWKSCache: f.cache, JWKSCacheKey: func(id string) string { return "jwks:" + id }, JWKSCacheTTL: time.Minute,
	})
	return f
}

func (f *fixture) create(t *testing.T, name string, usage kmsmodels.KeyUsage, algorithm string) uuid.UUID {
	t.Helper()
	project := projectID
	return f.keys.Put(&kmsmodels.KmsKeyDetails{
		Name: name, OrgID: f.actor.OrgID, ProjectID: &project, KeyUsage: usage, EncryptionAlgorithm: algorithm, IsExportable: true,
	}).ID
}

func requireRefused(t *testing.T, err error, status int, message string) {
	t.Helper()
	var refusal *errutil.Error
	require.ErrorAs(t, err, &refusal)
	assert.Equal(t, status, refusal.Status)
	assert.Equal(t, message, refusal.Message)
}

func TestCreate(t *testing.T) {
	ctx := t.Context()
	f := newFixture(t, cmektest.AllActions, false)

	key, err := f.svc.Create(ctx, f.actor, service.CreateInput{
		ProjectID: projectID, Name: "signer", KeyUsage: kmsmodels.KeyUsageSignVerify, Algorithm: kmsmodels.AlgorithmRSA4096,
		IsExportable: true, IsPublicKeyPublished: true,
	})
	require.NoError(t, err)
	assert.Equal(t, 1, key.Version)
	assert.True(t, key.IsPublicKeyPublished)
	before := f.keys.Snapshot()

	_, err = f.svc.Create(ctx, f.actor, service.CreateInput{ProjectID: projectID, Name: "signer", KeyUsage: kmsmodels.KeyUsageEncryptDecrypt, Algorithm: kmsmodels.AlgorithmAES256GCM})
	requireRefused(t, err, 400, `A KMS key with the name "signer" already exists for the project with ID "project-1"`)

	_, err = f.svc.Create(ctx, f.actor, service.CreateInput{ProjectID: projectID, Name: "aes", KeyUsage: kmsmodels.KeyUsageEncryptDecrypt, Algorithm: kmsmodels.AlgorithmAES256GCM, IsPublicKeyPublished: true})
	requireRefused(t, err, 400, "Key 'aes' can't publish its public key. Only sign-verify keys using RSA, ECC or ED25519 can be published.")

	_, err = f.svc.Create(ctx, f.actor, service.CreateInput{ProjectID: projectID, Name: "pqc", KeyUsage: kmsmodels.KeyUsageSignVerify, Algorithm: kmsmodels.AlgorithmMLDSA65})
	requireRefused(t, err, 400, "Your license does not include PQC algorithms. Please upgrade to the Enterprise plan to use a PQC algorithm.")

	_, err = f.svc.Create(ctx, f.actor, service.CreateInput{ProjectID: "other-project", Name: "x", KeyUsage: kmsmodels.KeyUsageEncryptDecrypt, Algorithm: kmsmodels.AlgorithmAES256GCM})
	requireRefused(t, err, 403, "You are not a member of this project")
	assert.Equal(t, before, f.keys.Snapshot())
}

func TestCreate_PermissionOrder(t *testing.T) {
	ctx := t.Context()
	f := newFixture(t, cmektest.Actions{service.ActionCreate}, true)

	_, err := f.svc.Create(ctx, f.actor, service.CreateInput{ProjectID: projectID, Name: "aes", KeyUsage: kmsmodels.KeyUsageEncryptDecrypt, Algorithm: kmsmodels.AlgorithmAES256GCM, IsPublicKeyPublished: true})
	requireRefused(t, err, 403, "You are not allowed to publish-public-key on cmek")

	key, err := f.svc.Create(ctx, f.actor, service.CreateInput{ProjectID: projectID, Name: "kem", KeyUsage: kmsmodels.KeyUsageEncapsulateDecapsulate, Algorithm: kmsmodels.AlgorithmMLKEM768})
	require.NoError(t, err)
	assert.Equal(t, kmsmodels.AlgorithmMLKEM768, key.Algorithm)

	viewer := newFixture(t, cmektest.Actions{service.ActionRead}, true)
	_, err = viewer.svc.Create(ctx, viewer.actor, service.CreateInput{ProjectID: projectID, Name: "aes", KeyUsage: kmsmodels.KeyUsageEncryptDecrypt, Algorithm: kmsmodels.AlgorithmAES256GCM})
	requireRefused(t, err, 403, "You are not allowed to create on cmek")
	assert.Empty(t, viewer.keys.Snapshot())
}

func TestKeyLookupGuards(t *testing.T) {
	ctx := t.Context()
	f := newFixture(t, cmektest.AllActions, false)
	project := projectID
	reserved := f.keys.Put(&kmsmodels.KmsKeyDetails{Name: "reserved", OrgID: f.actor.OrgID, ProjectID: &project, IsReserved: true}).ID
	external := f.keys.Put(&kmsmodels.KmsKeyDetails{Name: "external", OrgID: f.actor.OrgID, ProjectID: &project, IsExternal: true}).ID
	foreign := f.keys.Put(&kmsmodels.KmsKeyDetails{Name: "foreign", OrgID: uuid.New(), ProjectID: &project}).ID
	orgKey := f.keys.Put(&kmsmodels.KmsKeyDetails{Name: "org", OrgID: f.actor.OrgID}).ID
	missing := uuid.New()
	before := f.keys.Snapshot()

	for _, id := range []uuid.UUID{reserved, external, foreign, missing} {
		_, err := f.svc.Get(ctx, f.actor, id)
		requireRefused(t, err, 404, `Key with ID "`+id.String()+`" not found`)
		_, err = f.svc.Delete(ctx, f.actor, id)
		requireRefused(t, err, 404, "Key with ID "+id.String()+" not found")
		_, err = f.svc.Rotate(ctx, f.actor, id)
		requireRefused(t, err, 404, "Key with ID "+id.String()+" not found")
	}
	_, err := f.svc.Get(ctx, f.actor, orgKey)
	requireRefused(t, err, 400, "Key is not customer managed")

	// Encrypt and decrypt take any project key, so a reserved one is refused as not customer managed and an external one passes.
	_, _, err = f.svc.Encrypt(ctx, f.actor, reserved, []byte("x"))
	requireRefused(t, err, 400, "Key is not customer managed")
	_, _, err = f.svc.Encrypt(ctx, f.actor, external, []byte("x"))
	require.NoError(t, err)
	_, _, err = f.svc.Encrypt(ctx, f.actor, foreign, []byte("x"))
	requireRefused(t, err, 404, `Key with ID "`+foreign.String()+`" not found`)
	assert.Equal(t, before, f.keys.Snapshot())
}

func TestUpdateRotateDelete(t *testing.T) {
	ctx := t.Context()
	f := newFixture(t, cmektest.AllActions, false)
	aes := f.create(t, "aes", kmsmodels.KeyUsageEncryptDecrypt, kmsmodels.AlgorithmAES256GCM)
	f.create(t, "other", kmsmodels.KeyUsageEncryptDecrypt, kmsmodels.AlgorithmAES256GCM)
	f.cache.Items["jwks:"+aes.String()] = `{"keys":[]}`

	taken, publish, disabled, protect := "other", true, true, true
	_, err := f.svc.Update(ctx, f.actor, aes, service.KeyChanges{Name: &taken})
	requireRefused(t, err, 400, `A KMS key with the name "other" already exists for the project with ID "project-1"`)
	_, err = f.svc.Update(ctx, f.actor, aes, service.KeyChanges{IsPublicKeyPublished: &publish})
	requireRefused(t, err, 400, "Key 'aes' can't publish its public key. Only sign-verify keys using RSA, ECC or ED25519 can be published.")
	assert.Contains(t, f.cache.Items, "jwks:"+aes.String())

	rotated, err := f.svc.Rotate(ctx, f.actor, aes)
	require.NoError(t, err)
	assert.Equal(t, 2, rotated.Version)

	updated, err := f.svc.Update(ctx, f.actor, aes, service.KeyChanges{IsDisabled: &disabled, HasDeleteProtection: &protect})
	require.NoError(t, err)
	assert.True(t, updated.IsDisabled)
	assert.Equal(t, 2, updated.Version)
	assert.NotContains(t, f.cache.Items, "jwks:"+aes.String())

	before := f.keys.Snapshot()
	_, err = f.svc.Rotate(ctx, f.actor, aes)
	requireRefused(t, err, 400, "Key is disabled")
	_, err = f.svc.Delete(ctx, f.actor, aes)
	requireRefused(t, err, 400, "Key with ID "+aes.String()+" has delete protection enabled. Disable delete protection on the key before deleting it.")
	assert.Equal(t, before, f.keys.Snapshot())

	unprotect := false
	_, err = f.svc.Update(ctx, f.actor, aes, service.KeyChanges{HasDeleteProtection: &unprotect})
	require.NoError(t, err)
	_, err = f.svc.Delete(ctx, f.actor, aes)
	require.NoError(t, err)
	assert.NotContains(t, f.keys.Snapshot(), aes)
}

// Ports the KMS role cases: a cryptographic operator uses keys but cannot manage or rotate them, a viewer only reads.
func TestRoles(t *testing.T) {
	ctx := t.Context()
	operator := cmektest.Actions{
		service.ActionEncrypt, service.ActionDecrypt, service.ActionSign, service.ActionVerify,
		service.ActionGenerateMac, service.ActionVerifyMac, service.ActionEncapsulate, service.ActionDecapsulate,
	}
	f := newFixture(t, operator, true)
	aes := f.create(t, "aes", kmsmodels.KeyUsageEncryptDecrypt, kmsmodels.AlgorithmAES256GCM)
	kem := f.create(t, "kem", kmsmodels.KeyUsageEncapsulateDecapsulate, kmsmodels.AlgorithmMLKEM768)
	signer := f.create(t, "signer", kmsmodels.KeyUsageSignVerify, kmsmodels.AlgorithmED25519)
	before := f.keys.Snapshot()

	ciphertext, project, err := f.svc.Encrypt(ctx, f.actor, aes, []byte("hello"))
	require.NoError(t, err)
	assert.Equal(t, projectID, project)
	plaintext, _, err := f.svc.Decrypt(ctx, f.actor, aes, ciphertext)
	require.NoError(t, err)
	assert.Equal(t, "hello", string(plaintext))
	_, err = f.svc.Encapsulate(ctx, f.actor, kem)
	require.NoError(t, err)
	_, err = f.svc.Decapsulate(ctx, f.actor, kem, []byte("ct"))
	require.NoError(t, err)

	// Signing rights are enough to read the public key and the signing algorithms, but not the key itself.
	_, _, err = f.svc.PublicKey(ctx, f.actor, signer)
	require.NoError(t, err)
	algorithms, _, err := f.svc.SigningAlgorithms(ctx, f.actor, signer)
	require.NoError(t, err)
	assert.Equal(t, []kmsmodels.SigningAlgorithm{kmsmodels.SigningED25519}, algorithms)
	_, err = f.svc.Get(ctx, f.actor, signer)
	requireRefused(t, err, 403, "You are not allowed to read on cmek")

	_, err = f.svc.Rotate(ctx, f.actor, aes)
	requireRefused(t, err, 403, "You are not allowed to rotate on cmek")
	_, err = f.svc.Delete(ctx, f.actor, aes)
	requireRefused(t, err, 403, "You are not allowed to delete on cmek")
	_, _, err = f.svc.PrivateKey(ctx, f.actor, aes)
	requireRefused(t, err, 403, "You are not allowed to export-private-key on cmek")
	assert.Equal(t, before, f.keys.Snapshot())

	f.perm.ByProject[projectID] = cmektest.Actions{service.ActionRead}
	_, err = f.svc.Encapsulate(ctx, f.actor, kem)
	requireRefused(t, err, 403, "You are not allowed to encapsulate on cmek")
	_, err = f.svc.Decapsulate(ctx, f.actor, kem, []byte("ct"))
	requireRefused(t, err, 403, "You are not allowed to decapsulate on cmek")
	_, _, err = f.svc.Encrypt(ctx, f.actor, aes, []byte("hello"))
	requireRefused(t, err, 403, "You are not allowed to encrypt on cmek")
	keys, total, err := f.svc.List(ctx, f.actor, service.ListQuery{ProjectID: projectID, Limit: 2})
	require.NoError(t, err)
	assert.Equal(t, 3, total)
	assert.Len(t, keys, 2)
}

func TestOperationRejections(t *testing.T) {
	ctx := t.Context()
	f := newFixture(t, cmektest.AllActions, true)
	aes := f.create(t, "aes", kmsmodels.KeyUsageEncryptDecrypt, kmsmodels.AlgorithmAES256GCM)
	kem := f.create(t, "kem", kmsmodels.KeyUsageEncapsulateDecapsulate, kmsmodels.AlgorithmMLKEM768)
	mac := f.create(t, "mac", kmsmodels.KeyUsageGenerateVerifyMac, kmsmodels.AlgorithmHMACSHA256)

	_, _, err := f.svc.Decrypt(ctx, f.actor, aes, []byte("garbage"))
	requireRefused(t, err, 400, "The ciphertext could not be decrypted with this key. Check that it was encrypted with this key and has not been modified.")
	_, err = f.svc.UnwrapKey(ctx, f.actor, kem, []byte("garbage"))
	requireRefused(t, err, 400, "The wrapped key could not be unwrapped with this key. Check that it was wrapped with this key and has not been modified.")
	_, err = f.svc.Encapsulate(ctx, f.actor, aes)
	requireRefused(t, err, 400, "Key with ID '"+aes.String()+"' is not intended for key encapsulation")
	_, err = f.svc.GenerateMac(ctx, f.actor, aes, []byte("x"))
	requireRefused(t, err, 400, "Key with ID '"+aes.String()+"' is not intended for MAC generation")
	_, err = f.svc.VerifyMac(ctx, f.actor, aes, []byte("x"), []byte("y"))
	requireRefused(t, err, 400, "Key with ID '"+aes.String()+"' is not intended for MAC verification")
	_, _, err = f.svc.SigningAlgorithms(ctx, f.actor, aes)
	requireRefused(t, err, 400, "Key with ID '"+aes.String()+"' is not intended for signing")

	generated, err := f.svc.GenerateMac(ctx, f.actor, mac, []byte("x"))
	require.NoError(t, err)
	verified, err := f.svc.VerifyMac(ctx, f.actor, mac, []byte("x"), generated.Mac)
	require.NoError(t, err)
	assert.True(t, verified.Valid)
	assert.Equal(t, kmsmodels.AlgorithmHMACSHA256, verified.Algorithm)

	wrapped, err := f.svc.WrapKey(ctx, f.actor, kem, []byte("data key"))
	require.NoError(t, err)
	unwrapped, err := f.svc.UnwrapKey(ctx, f.actor, kem, wrapped.WrappedKey)
	require.NoError(t, err)
	assert.Equal(t, "data key", string(unwrapped.Plaintext))

	disabled := true
	_, err = f.svc.Update(ctx, f.actor, kem, service.KeyChanges{IsDisabled: &disabled})
	require.NoError(t, err)
	_, err = f.svc.Encapsulate(ctx, f.actor, kem)
	requireRefused(t, err, 400, "Key is disabled")
	_, _, err = f.svc.PublicKey(ctx, f.actor, kem)
	requireRefused(t, err, 400, "Key is disabled")
}

func TestBulkExport(t *testing.T) {
	ctx := t.Context()
	f := newFixture(t, cmektest.AllActions, true)
	aes := f.create(t, "aes", kmsmodels.KeyUsageEncryptDecrypt, kmsmodels.AlgorithmAES256GCM)
	signer := f.create(t, "signer", kmsmodels.KeyUsageSignVerify, kmsmodels.AlgorithmED25519)
	missing := uuid.New()

	exported, project, err := f.svc.BulkExport(ctx, f.actor, []uuid.UUID{aes, signer, aes})
	require.NoError(t, err)
	assert.Equal(t, projectID, project)
	require.Len(t, exported, 2)
	assert.Nil(t, exported[0].PublicKey)
	assert.NotNil(t, exported[1].PublicKey)

	_, _, err = f.svc.BulkExport(ctx, f.actor, []uuid.UUID{missing})
	requireRefused(t, err, 404, "No keys found for the provided IDs")
	_, _, err = f.svc.BulkExport(ctx, f.actor, []uuid.UUID{aes, missing})
	requireRefused(t, err, 404, "Keys not found for IDs: "+missing.String())

	otherProject := "project-2"
	f.perm.ByProject[otherProject] = cmektest.AllActions
	elsewhere := f.keys.Put(&kmsmodels.KmsKeyDetails{Name: "elsewhere", OrgID: f.actor.OrgID, ProjectID: &otherProject, IsExportable: true}).ID
	_, _, err = f.svc.BulkExport(ctx, f.actor, []uuid.UUID{aes, elsewhere})
	requireRefused(t, err, 400, "All keys must belong to the same project")

	locked := f.keys.Put(&kmsmodels.KmsKeyDetails{Name: "locked", OrgID: f.actor.OrgID, ProjectID: &otherProject}).ID
	_, _, err = f.svc.BulkExport(ctx, f.actor, []uuid.UUID{locked})
	requireRefused(t, err, 400, "You are not allowed to export this key")
	_, _, err = f.svc.PrivateKey(ctx, f.actor, locked)
	requireRefused(t, err, 400, "You are not allowed to export this key")
}

func TestBulkImport_EachEntryStandsAlone(t *testing.T) {
	ctx := t.Context()
	f := newFixture(t, cmektest.AllActions, false)
	f.create(t, "taken", kmsmodels.KeyUsageEncryptDecrypt, kmsmodels.AlgorithmAES256GCM)

	imported, failures, err := f.svc.BulkImport(ctx, f.actor, projectID, []service.ImportEntry{
		{Name: "fresh", KeyUsage: kmsmodels.KeyUsageEncryptDecrypt, Algorithm: kmsmodels.AlgorithmAES256GCM, Material: []byte("k")},
		{Name: "taken", KeyUsage: kmsmodels.KeyUsageEncryptDecrypt, Algorithm: kmsmodels.AlgorithmAES256GCM, Material: []byte("k")},
		{Name: "pqc", KeyUsage: kmsmodels.KeyUsageSignVerify, Algorithm: kmsmodels.AlgorithmMLDSA44, Material: []byte("k")},
		{Name: "empty", KeyUsage: kmsmodels.KeyUsageEncryptDecrypt, Algorithm: kmsmodels.AlgorithmAES256GCM},
	})
	require.NoError(t, err)
	require.Len(t, imported, 1)
	assert.Equal(t, "fresh", imported[0].Name)
	assert.Equal(t, []service.ImportFailure{
		{Name: "taken", Message: `A key with the name "taken" already exists in this project`},
		{Name: "pqc", Message: "Your license does not include PQC algorithms. Please upgrade to the Enterprise plan to use a PQC algorithm."},
		{Name: "empty", Message: "Invalid key material"},
	}, failures)

	f.perm.ByProject[projectID] = cmektest.Actions{service.ActionRead}
	before := f.keys.Snapshot()
	_, _, err = f.svc.BulkImport(ctx, f.actor, projectID, []service.ImportEntry{{Name: "denied", KeyUsage: kmsmodels.KeyUsageEncryptDecrypt, Algorithm: kmsmodels.AlgorithmAES256GCM, Material: []byte("k")}})
	requireRefused(t, err, 403, "You are not allowed to create on cmek")
	assert.Equal(t, before, f.keys.Snapshot())
}
