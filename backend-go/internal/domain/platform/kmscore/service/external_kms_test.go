package service

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/kmscore/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// fakeProviders stands in for AWS, GCP and Azure. Its cipher prefixes the
// plaintext, so a test can tell which key wrapped a value.
type fakeProviders struct {
	validateErr error
	unwrapErr   error
	opened      []string
	closed      int
	// unwrapped records the wrapped keys the last Azure client was asked to prove.
	unwrapped [][]byte
	gcpKeys   []string
}

type fakeClient struct {
	p      *fakeProviders
	prefix []byte
	aws    models.AwsInputs
}

func (c *fakeClient) ValidateConnection(context.Context) error { return c.p.validateErr }
func (c *fakeClient) Encrypt(_ context.Context, plain []byte) ([]byte, error) {
	return append(append([]byte{}, c.prefix...), plain...), nil
}
func (c *fakeClient) Decrypt(_ context.Context, blob []byte) ([]byte, error) {
	if !bytes.HasPrefix(blob, c.prefix) {
		return nil, errors.New("wrong key")
	}
	return blob[len(c.prefix):], nil
}
func (c *fakeClient) Close() error { c.p.closed++; return nil }
func (c *fakeClient) EnsureKey(context.Context) (models.AwsInputs, error) {
	if c.aws.KmsKeyID == nil {
		created := "created-key"
		c.aws.KmsKeyID = &created
	}
	return c.aws, nil
}
func (c *fakeClient) ListKeys(context.Context) ([]string, error) { return c.p.gcpKeys, nil }
func (c *fakeClient) ValidateUnwrap(_ context.Context, wrapped [][]byte) error {
	c.p.unwrapped = wrapped
	return c.p.unwrapErr
}

func (p *fakeProviders) Aws(_ context.Context, inputs models.AwsInputs) (AwsClient, error) {
	p.opened = append(p.opened, "aws")
	return &fakeClient{p: p, prefix: []byte("aws:"), aws: inputs}, nil
}
func (p *fakeProviders) Gcp(_ context.Context, inputs models.GcpInputs) (GcpClient, error) {
	p.opened = append(p.opened, "gcp")
	return &fakeClient{p: p, prefix: []byte("gcp:" + inputs.KeyName + ":")}, nil
}
func (p *fakeProviders) Azure(_ context.Context, inputs models.AzureInputs, _ *uuid.UUID) (AzureClient, error) {
	p.opened = append(p.opened, "azure")
	return &fakeClient{p: p, prefix: []byte("azure:" + inputs.VaultBaseURL + ":")}, nil
}

type externalKmsFixture struct {
	*dataKeyFixture
	providers *fakeProviders
	svc       *ExternalKms
}

func newExternalKmsFixture(t *testing.T) *externalKmsFixture {
	t.Helper()
	base := newDataKeyFixture(t)
	providers := &fakeProviders{}
	stores := fakeStores(base.fake)
	svc := NewExternalKms(slog.New(slog.NewTextHandler(io.Discard, nil)), &ExternalKmsDeps{
		Tx: pgtx.NewInMemoryRunner(stores, base.fake.Snapshot), Stores: stores, Providers: providers, DataKeys: base.svc,
	})
	return &externalKmsFixture{dataKeyFixture: base, providers: providers, svc: svc}
}

func awsAccessKeyInputs() models.ProviderInputs {
	return models.ProviderInputs{Type: models.ProviderAws, Aws: &models.AwsInputs{
		Credential: models.AwsCredential{Type: "access-key", Data: models.AwsCredentialData{AccessKey: "AKIA", SecretKey: "shh"}},
		AwsRegion:  "us-east-1",
	}}
}

func azureInputs(vault string) models.ProviderInputs {
	return models.ProviderInputs{Type: models.ProviderAzure, Azure: &models.AzureInputs{
		Credential: models.AzureCredential{Type: "client-secret", Data: models.AzureCredentialData{
			TenantID: uuid.NewString(), ClientID: uuid.NewString(), ClientSecret: "shh",
		}},
		VaultBaseURL: vault, KeyName: "infisical",
	}}
}

func (f *externalKmsFixture) create(t *testing.T, name string, provider models.ProviderInputs) *ExternalKmsDetails {
	t.Helper()
	created, err := f.svc.Create(context.Background(), CreateExternalKmsInput{OrgID: f.orgID, Name: name, Provider: provider})
	if err != nil {
		t.Fatal(err)
	}
	return created
}

func (f *externalKmsFixture) storedInputs(t *testing.T, id uuid.UUID) []byte {
	t.Helper()
	key, err := fakeStores(f.fake).Keys.FindByID(context.Background(), id)
	if err != nil || key == nil {
		t.Fatalf("key %s: %v", id, err)
	}
	return key.External.EncryptedProviderInputs
}

func changes(t *testing.T, providerType string, inputs map[string]any) *ProviderChanges {
	t.Helper()
	out := map[string]json.RawMessage{}
	for k, v := range inputs {
		raw, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		out[k] = raw
	}
	return &ProviderChanges{Type: providerType, Inputs: out}
}

func TestExternalKms_Create_StoresEncryptedInputsAndTheCreatedAwsKey(t *testing.T) {
	f := newExternalKmsFixture(t)
	created := f.create(t, "aws-kms", awsAccessKeyInputs())

	if created.Inputs.Aws.KmsKeyID == nil || *created.Inputs.Aws.KmsKeyID != "created-key" {
		t.Fatalf("the AWS key the provider created was not kept: %+v", created.Inputs.Aws)
	}
	if bytes.Contains(f.storedInputs(t, created.Key.ID), []byte("shh")) {
		t.Fatal("the provider inputs were stored in plaintext")
	}
	if created.Key.External.ProviderInputsVersion != models.ProviderInputsVersionOrgBoundExternalID {
		t.Fatalf("version = %d", created.Key.External.ProviderInputsVersion)
	}
	read, err := f.svc.Get(context.Background(), created.Key.ID)
	if err != nil {
		t.Fatal(err)
	}
	if read.Inputs.Aws.Credential.Data.SecretKey != "shh" || *read.Inputs.Aws.KmsKeyID != "created-key" {
		t.Fatalf("read back %+v", read.Inputs.Aws)
	}
	if f.providers.closed != len(f.providers.opened) {
		t.Fatalf("opened %d clients, closed %d", len(f.providers.opened), f.providers.closed)
	}
}

func TestExternalKms_Create_RefusedByTheProviderStoresNothing(t *testing.T) {
	f := newExternalKmsFixture(t)
	f.providers.validateErr = errors.New("access denied")

	_, err := f.svc.Create(context.Background(), CreateExternalKmsInput{OrgID: f.orgID, Name: "aws-kms", Provider: awsAccessKeyInputs()})
	wantStatus(t, err, http.StatusBadRequest, "AWS error: access denied")
	if keys, _ := f.svc.List(context.Background(), f.orgID); len(keys) != 0 {
		t.Fatalf("%d external KMS stored after a refused create", len(keys))
	}
	if f.providers.closed != 1 {
		t.Fatal("the provider client was not closed")
	}
}

func TestExternalKms_Create_CountCap(t *testing.T) {
	f := newExternalKmsFixture(t)
	f.create(t, "first", awsAccessKeyInputs())
	limit := &CountCap{RootOrgID: f.orgID, AssertWithin: func(used int) error {
		if used >= 1 {
			return errutil.BadRequest("too many")
		}
		return nil
	}}
	opened := len(f.providers.opened)

	_, err := f.svc.Create(context.Background(), CreateExternalKmsInput{OrgID: f.orgID, Name: "second", Provider: awsAccessKeyInputs(), CountCap: limit})
	wantStatus(t, err, http.StatusBadRequest, "too many")
	if len(f.providers.opened) != opened {
		t.Fatal("the provider was contacted before the limit was checked")
	}
	if keys, _ := f.svc.List(context.Background(), f.orgID); len(keys) != 1 {
		t.Fatalf("%d external KMS, want 1", len(keys))
	}
}

func TestExternalKms_Get_Unknown(t *testing.T) {
	f := newExternalKmsFixture(t)
	id := uuid.New()
	_, err := f.svc.Get(context.Background(), id)
	wantStatus(t, err, http.StatusNotFound, "External KMS with ID '"+id.String()+"' not found")

	_, err = f.svc.GetByName(context.Background(), f.orgID, "missing")
	wantStatus(t, err, http.StatusNotFound, "External KMS with name 'missing' not found")
}

func TestExternalKms_Update_RenamesWithoutContactingTheProvider(t *testing.T) {
	f := newExternalKmsFixture(t)
	created := f.create(t, "aws-kms", awsAccessKeyInputs())
	before := f.storedInputs(t, created.Key.ID)
	opened := len(f.providers.opened)
	name, description := "renamed", "for prod"

	updated, err := f.svc.Update(context.Background(), created.Key.ID, UpdateExternalKmsInput{Name: &name, Description: &description})
	if err != nil {
		t.Fatal(err)
	}
	if updated.Key.Name != "renamed" || updated.Key.Description == nil || *updated.Key.Description != "for prod" {
		t.Fatalf("got %q %v", updated.Key.Name, updated.Key.Description)
	}
	if len(f.providers.opened) != opened || !bytes.Equal(before, f.storedInputs(t, created.Key.ID)) {
		t.Fatal("a rename touched the provider inputs")
	}
}

func TestExternalKms_Update_ProviderMismatch(t *testing.T) {
	f := newExternalKmsFixture(t)
	created := f.create(t, "aws-kms", awsAccessKeyInputs())
	before := f.storedInputs(t, created.Key.ID)

	_, err := f.svc.Update(context.Background(), created.Key.ID, UpdateExternalKmsInput{Provider: changes(t, models.ProviderGcp, nil)})
	wantStatus(t, err, http.StatusBadRequest, "KMS provider mismatch. Expected gcp, got aws")
	if !bytes.Equal(before, f.storedInputs(t, created.Key.ID)) {
		t.Fatal("inputs changed")
	}
}

func TestExternalKms_Update_RefusedCredentialsLeaveTheStoredOnes(t *testing.T) {
	f := newExternalKmsFixture(t)
	created := f.create(t, "aws-kms", awsAccessKeyInputs())
	before := f.storedInputs(t, created.Key.ID)
	f.providers.validateErr = errors.New("bad region")

	_, err := f.svc.Update(context.Background(), created.Key.ID, UpdateExternalKmsInput{
		Provider: changes(t, models.ProviderAws, map[string]any{"awsRegion": "eu-west-1"}),
	})
	wantStatus(t, err, http.StatusBadRequest, "AWS error: bad region")
	if !bytes.Equal(before, f.storedInputs(t, created.Key.ID)) {
		t.Fatal("inputs changed after a refused update")
	}
}

func TestExternalKms_Update_MergesAPartialChange(t *testing.T) {
	f := newExternalKmsFixture(t)
	created := f.create(t, "aws-kms", awsAccessKeyInputs())

	updated, err := f.svc.Update(context.Background(), created.Key.ID, UpdateExternalKmsInput{
		Provider: changes(t, models.ProviderAws, map[string]any{"awsRegion": "eu-west-1"}),
	})
	if err != nil {
		t.Fatal(err)
	}
	got := updated.Inputs.Aws
	if got.AwsRegion != "eu-west-1" || got.Credential.Data.SecretKey != "shh" || *got.KmsKeyID != "created-key" {
		t.Fatalf("merged inputs %+v", got)
	}
	read, err := f.svc.Get(context.Background(), created.Key.ID)
	if err != nil || read.Inputs.Aws.AwsRegion != "eu-west-1" {
		t.Fatalf("stored %+v, %v", read, err)
	}
}

func TestExternalKms_Update_AzureKeyNameCannotChange(t *testing.T) {
	f := newExternalKmsFixture(t)
	created := f.create(t, "azure-kms", azureInputs("https://one.vault.azure.net"))
	before := f.storedInputs(t, created.Key.ID)

	_, err := f.svc.Update(context.Background(), created.Key.ID, UpdateExternalKmsInput{
		Provider: changes(t, models.ProviderAzure, map[string]any{"keyName": "another"}),
	})
	wantStatus(t, err, http.StatusBadRequest, "The key of an Azure Key Vault KMS can't be changed, because projects are encrypted with key 'infisical'. To use another key, add a new external KMS and switch each project to it.")
	if !bytes.Equal(before, f.storedInputs(t, created.Key.ID)) {
		t.Fatal("inputs changed")
	}
}

func TestExternalKms_Update_AzureVaultChangeNeedsTheCredential(t *testing.T) {
	f := newExternalKmsFixture(t)
	created := f.create(t, "azure-kms", azureInputs("https://one.vault.azure.net"))
	before := f.storedInputs(t, created.Key.ID)

	_, err := f.svc.Update(context.Background(), created.Key.ID, UpdateExternalKmsInput{
		Provider: changes(t, models.ProviderAzure, map[string]any{"vaultBaseUrl": "https://two.vault.azure.net"}),
	})
	wantStatus(t, err, http.StatusBadRequest, "To change the vault of an Azure Key Vault KMS, send the credential, client secret included, in the same request.")
	if !bytes.Equal(before, f.storedInputs(t, created.Key.ID)) {
		t.Fatal("inputs changed")
	}
}

func TestExternalKms_Delete_ReturnsWhatWasDeleted(t *testing.T) {
	f := newExternalKmsFixture(t)
	created := f.create(t, "aws-kms", awsAccessKeyInputs())

	deleted, err := f.svc.Delete(context.Background(), created.Key.ID)
	if err != nil || deleted.Key.ID != created.Key.ID {
		t.Fatalf("%+v, %v", deleted, err)
	}
	_, err = f.svc.Get(context.Background(), created.Key.ID)
	wantStatus(t, err, http.StatusNotFound, "External KMS with ID '"+created.Key.ID.String()+"' not found")
}

func TestExternalKms_FetchGcpKeys(t *testing.T) {
	f := newExternalKmsFixture(t)
	f.providers.gcpKeys = []string{"projects/p/locations/global/keyRings/r/cryptoKeys/k"}

	keys, err := f.svc.FetchGcpKeys(context.Background(), models.GcpCredential{}, "global")
	if err != nil || len(keys) != 1 {
		t.Fatalf("%v, %v", keys, err)
	}
	if f.providers.closed != 1 {
		t.Fatal("the GCP client was not closed")
	}
}

func TestExternalKeyCipher_RoundTripsThroughTheStoredKey(t *testing.T) {
	f := newExternalKmsFixture(t)
	created := f.create(t, "aws-kms", awsAccessKeyInputs())
	cipher := NewExternalKeyCipher(f.providers)
	orgCipher, err := f.dataKeyFixture.svc.OrganizationCipher(context.Background(), f.orgID)
	if err != nil {
		t.Fatal(err)
	}
	ref := created.Key.ExternalRef()

	blob, err := cipher.Encrypt(context.Background(), ref, orgCipher, []byte("data key"))
	if err != nil || !bytes.HasPrefix(blob, []byte("aws:")) {
		t.Fatalf("%q, %v", blob, err)
	}
	plain, err := cipher.Decrypt(context.Background(), ref, orgCipher, blob)
	if err != nil || string(plain) != "data key" {
		t.Fatalf("%q, %v", plain, err)
	}
	if err := cipher.AssertInputsAllowed(context.Background(), ref, orgCipher, fakeStores(f.fake)); err != nil {
		t.Fatal(err)
	}
}
