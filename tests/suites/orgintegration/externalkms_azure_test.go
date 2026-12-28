package orgintegration_test

import (
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/azure"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/secretmanager"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/infra/fakenet"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/Infisical/infisical/tests/internal/spec"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

const azureVaultScope = "https://vault.azure.net/.default"

// azureKeyVault is an Entra app registration with a client secret, and the Key Vault key
// that app may wrap and unwrap with, as an admin sets them up before adding the KMS.
type azureKeyVault struct {
	tenantID     string
	clientID     string
	clientSecret string
	vault        string
	keyName      string

	entra *azure.ControlPlane
	kv    *azure.VaultControlPlane
}

func newAzureKeyVault(t *testing.T, tn *harness.Tenant) azureKeyVault {
	t.Helper()
	admin := fixture.FakenetAdmin(t, tn)
	az := azureKeyVault{
		tenantID:     uuid.NewString(),
		clientID:     uuid.NewString(),
		clientSecret: "secret-" + id.Nonce(),
		vault:        "kv" + id.Short(),
		keyName:      "wrap-" + id.Short(),
	}
	az.entra = azure.Open(t, admin, az.tenantID)
	az.entra.RegisterSecret(t, az.clientID, az.clientSecret)
	az.kv = azure.OpenKeyVault(t, admin, az.clientID)
	az.kv.Seed(t, azure.WithVaultKey(az.vault, az.keyName))
	return az
}

func azureVaultURL(vault string) string { return "https://" + vault + ".vault.azure.net" }

func (az azureKeyVault) credential() map[string]any {
	return map[string]any{"type": "client-secret", "data": map[string]any{
		"tenantId": az.tenantID, "clientId": az.clientID, "clientSecret": az.clientSecret,
	}}
}

func azureKMSBody(az azureKeyVault) map[string]any {
	return map[string]any{
		"name": "kms-" + id.Short(),
		"configuration": map[string]any{
			"credential":   az.credential(),
			"vaultBaseUrl": azureVaultURL(az.vault),
			"keyName":      az.keyName,
		},
	}
}

// newAzureKMS adds an Azure Key Vault KMS to the tenant and returns the vault behind it
// and the KMS ID.
func newAzureKMS(t *testing.T, tn *harness.Tenant) (azureKeyVault, string) {
	t.Helper()
	az := newAzureKeyVault(t, tn)
	res, err := tn.Admin.API.CreateAzureExternalKmsWithBodyWithResponse(t.Context(), "application/json", jsonBody(t, azureKMSBody(az)))
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "creating an Azure KMS returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return az, res.JSON200.Id.String()
}

// azureKMSConfig is what an admin reads back of an Azure KMS. The credentials hash
// changes with any part of the credential, the client secret included.
type azureKMSConfig struct {
	TenantID        string
	ClientID        string
	VaultBaseURL    string
	KeyName         string
	CredentialsHash string
}

func storedAzureKMS(t *testing.T, tn *harness.Tenant, kmsID string) azureKMSConfig {
	t.Helper()
	res, err := tn.Admin.API.GetAzureExternalKmsWithResponse(t.Context(), kmsID)
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
	var out struct {
		ExternalKms struct {
			CredentialsHash string `json:"credentialsHash"`
			Configuration   struct {
				Credential struct {
					Data struct {
						TenantID string `json:"tenantId"`
						ClientID string `json:"clientId"`
					} `json:"data"`
				} `json:"credential"`
				VaultBaseURL string `json:"vaultBaseUrl"`
				KeyName      string `json:"keyName"`
			} `json:"configuration"`
		} `json:"externalKms"`
	}
	require.NoError(t, json.Unmarshal(res.Body, &out))
	cfg := out.ExternalKms.Configuration
	require.NotEmptyf(t, cfg.VaultBaseURL, "the configuration is not an Azure one: %s", res.Body)
	require.NotEmpty(t, out.ExternalKms.CredentialsHash)
	return azureKMSConfig{
		TenantID: cfg.Credential.Data.TenantID, ClientID: cfg.Credential.Data.ClientID,
		VaultBaseURL: cfg.VaultBaseURL, KeyName: cfg.KeyName, CredentialsHash: out.ExternalKms.CredentialsHash,
	}
}

func updateAzureKMS(t *testing.T, tn *harness.Tenant, kmsID string, configuration map[string]any) *api.UpdateAzureExternalKmsResponse {
	t.Helper()
	res, err := tn.Admin.API.UpdateAzureExternalKmsWithBodyWithResponse(t.Context(), kmsID, "application/json",
		jsonBody(t, map[string]any{"configuration": configuration}))
	require.NoError(t, err)
	return res
}

func switchProjectKMS(t *testing.T, proj *fixture.Project, kms map[string]any) {
	t.Helper()
	res, err := proj.Tenant().Admin.API.UpdateProjectKmsKeyWithBodyWithResponse(t.Context(), proj.ID, "application/json",
		jsonBody(t, map[string]any{"kms": kms}))
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
}

func externalKMSChoice(kmsID string) map[string]any {
	return map[string]any{"type": "external", "kmsId": kmsID}
}

// azureKeyedProject is a project holding the secret TOKEN in dev, switched to an Azure
// Key Vault KMS. wrappedBy is the key version Key Vault wrapped the project's key with.
type azureKeyedProject struct {
	azureKeyVault
	kmsID     string
	proj      *fixture.Project
	wrappedBy string
}

const azureKeyedSecretValue = "value-under-azure"

func newAzureKeyedProject(t *testing.T, tn *harness.Tenant) azureKeyedProject {
	t.Helper()
	az, kmsID := newAzureKMS(t, tn)
	proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
	secretmanager.CreateSecret(t, proj, "dev", "TOKEN", azureKeyedSecretValue)
	mark := az.kv.Mark(t)
	switchProjectKMS(t, proj, externalKMSChoice(kmsID))
	wrapped := az.kv.ExpectEvent[azure.VaultKeyWrapped](t, nil, fakenet.Since(mark))
	return azureKeyedProject{azureKeyVault: az, kmsID: kmsID, proj: proj, wrappedBy: wrapped.Version}
}

func (p azureKeyedProject) secretValue(t *testing.T) string {
	t.Helper()
	return secretmanager.GetSecret(t, p.proj, "dev", "TOKEN").Value
}

func TestExternalKMS_AzureCreate(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should store an Azure Key Vault KMS and return its vault and key without the client secret", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		az := newAzureKeyVault(t, tn)

		// Action
		created, err := tn.Admin.API.CreateAzureExternalKmsWithBodyWithResponse(t.Context(), "application/json", jsonBody(t, azureKMSBody(az)))

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, created.JSON200, "creating an Azure KMS returned %d: %s", created.StatusCode(), apierr.Body(created.Body))
		kmsID := created.JSON200.Id.String()
		got, err := tn.Admin.API.GetAzureExternalKmsWithResponse(t.Context(), kmsID)
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, got.StatusCode(), got.Body)
		generic, err := tn.Admin.API.GetExternalKmsByIdWithResponse(t.Context(), kmsID)
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, generic.StatusCode(), generic.Body)
		listed, err := tn.Admin.API.ListExternalKmsWithResponse(t.Context())
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, listed.StatusCode(), listed.Body)
		for name, body := range map[string]string{
			"create": string(created.Body), "get": string(got.Body), "get by id": string(generic.Body), "list": string(listed.Body),
		} {
			require.Containsf(t, body, kmsID, "%s does not name the KMS", name)
			require.NotContainsf(t, body, az.clientSecret, "%s revealed the client secret", name)
		}
		sanitized := map[string]any{
			"credential":   map[string]any{"type": "client-secret", "data": map[string]any{"tenantId": az.tenantID, "clientId": az.clientID}},
			"vaultBaseUrl": azureVaultURL(az.vault),
			"keyName":      az.keyName,
		}
		require.Equal(t, sanitized, jsonAt(t, got.Body, "externalKms", "configuration"))
		require.Equal(t, sanitized, jsonAt(t, generic.Body, "externalKms", "external", "providerInput"))
		// A later use of the key can sign in again, so require the grant, not a count.
		require.Contains(t, az.entra.State(t).SecretGrants, azure.SecretGrant{ClientID: az.clientID, Scope: azureVaultScope})
	})

	t.Run("should refuse a client secret Entra rejects, relay Entra's reason and store nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		az := newAzureKeyVault(t, tn)
		az.clientSecret = "wrong-" + id.Nonce()

		// Action
		res, err := tn.Admin.API.CreateAzureExternalKmsWithBodyWithResponse(t.Context(), "application/json", jsonBody(t, azureKMSBody(az)))

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusBadRequest, res.StatusCode(), res.Body)
		require.Contains(t, apierr.Message(res.Body), "AADSTS7000215: Invalid client secret provided.")
		require.NotContains(t, string(res.Body), "Trace ID")
		require.Zero(t, externalKMSCount(t, tn.Admin.API))
	})

	t.Run("should refuse a key the vault does not hold and store nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		az := newAzureKeyVault(t, tn)
		az.keyName = "absent-" + id.Short()

		// Action
		res, err := tn.Admin.API.CreateAzureExternalKmsWithBodyWithResponse(t.Context(), "application/json", jsonBody(t, azureKMSBody(az)))

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusBadRequest, res.StatusCode(), res.Body)
		require.Contains(t, apierr.Message(res.Body), "'"+az.keyName+"'")
		require.Zero(t, externalKMSCount(t, tn.Admin.API))
	})

	t.Run("should refuse a key the application may not unwrap with and store nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		az := newAzureKeyVault(t, tn)
		az.kv.Seed(t, azure.DenyVaultAction(az.vault, azure.VaultKeysUnwrap))

		// Action
		res, err := tn.Admin.API.CreateAzureExternalKmsWithBodyWithResponse(t.Context(), "application/json", jsonBody(t, azureKMSBody(az)))

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusBadRequest, res.StatusCode(), res.Body)
		require.Contains(t, apierr.Message(res.Body), "Key Vault Crypto Service Encryption User")
		require.Zero(t, externalKMSCount(t, tn.Admin.API))
	})

	t.Run("should refuse a vault URL outside Azure Key Vault and call nothing", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `The access token works on every vault the application can reach, so it may only ever be sent
			to a Key Vault host. The URL is refused while the request is validated, before anything is
			called, which is why Entra's grants can be read as soon as the response is back.`)

		// Setup
		tn := h.NewTenant(t)
		az := newAzureKeyVault(t, tn)
		body := azureKMSBody(az)
		body["configuration"].(map[string]any)["vaultBaseUrl"] = "https://" + az.vault + ".vault.azure.net.evil.test"

		// Action
		res, err := tn.Admin.API.CreateAzureExternalKmsWithBodyWithResponse(t.Context(), "application/json", jsonBody(t, body))

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusUnprocessableEntity, res.StatusCode(), res.Body)
		require.Contains(t, string(res.Body), `"vaultBaseUrl"`)
		require.Zero(t, externalKMSCount(t, tn.Admin.API))
		require.Empty(t, az.entra.State(t).SecretGrants)
	})
}

func TestExternalKMS_AzureUpdate(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should refuse new credentials Entra rejects and keep the stored ones", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		az, kmsID := newAzureKMS(t, tn)
		before := storedAzureKMS(t, tn, kmsID)
		rejected := az
		rejected.clientSecret = "wrong-" + id.Nonce()

		// Action
		res := updateAzureKMS(t, tn, kmsID, map[string]any{"credential": rejected.credential()})

		// Assert
		requireStatus(t, http.StatusBadRequest, res.StatusCode(), res.Body)
		require.Contains(t, apierr.Message(res.Body), "AADSTS7000215")
		require.Equal(t, before, storedAzureKMS(t, tn, kmsID))
	})

	t.Run("should refuse another key name and keep the configuration", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		az, kmsID := newAzureKMS(t, tn)
		before := storedAzureKMS(t, tn, kmsID)
		other := "other-" + id.Short()
		az.kv.Seed(t, azure.WithVaultKey(az.vault, other))

		// Action
		res := updateAzureKMS(t, tn, kmsID, map[string]any{"keyName": other})

		// Assert
		requireStatus(t, http.StatusBadRequest, res.StatusCode(), res.Body)
		require.Contains(t, apierr.Message(res.Body), "can't be changed")
		require.Equal(t, before, storedAzureKMS(t, tn, kmsID))
	})

	t.Run("should refuse an AWS update sent to an Azure KMS and keep its configuration", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		_, kmsID := newAzureKMS(t, tn)
		before := storedAzureKMS(t, tn, kmsID)

		// Action
		res, err := tn.Admin.API.UpdateAwsExternalKmsWithBodyWithResponse(t.Context(), kmsID, "application/json",
			jsonBody(t, map[string]any{"configuration": map[string]any{"awsRegion": "us-east-1"}}))

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusBadRequest, res.StatusCode(), res.Body)
		require.Equal(t, "KMS provider mismatch. Expected aws, got azure", apierr.Message(res.Body))
		require.Equal(t, before, storedAzureKMS(t, tn, kmsID))
	})

	t.Run("should accept moving the KMS to a vault the key was restored into", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `A wrapped project key names only the key version that wrapped it. Restoring a key backup into
			another vault keeps the key's name and version ids, so the project's key still opens there.`)

		// Setup
		tn := h.NewTenant(t)
		p := newAzureKeyedProject(t, tn)
		restored := "kv" + id.Short()
		p.kv.Seed(t, azure.CopyVaultKey(p.vault, restored, p.keyName))

		// Action
		res := updateAzureKMS(t, tn, p.kmsID, map[string]any{"credential": p.credential(), "vaultBaseUrl": azureVaultURL(restored)})

		// Assert
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		require.Equal(t, azureVaultURL(restored), storedAzureKMS(t, tn, p.kmsID).VaultBaseURL)
		mark := p.kv.Mark(t)
		require.Equal(t, azureKeyedSecretValue, p.secretValue(t))
		p.kv.ExpectEvent[azure.VaultKeyUnwrapped](t, func(e azure.VaultKeyUnwrapped) bool {
			return e.Vault == restored && e.Version == p.wrappedBy
		}, fakenet.Since(mark))
	})

	t.Run("should refuse a vault whose key of the same name did not wrap the project's key", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		p := newAzureKeyedProject(t, tn)
		before := storedAzureKMS(t, tn, p.kmsID)
		unrelated := "kv" + id.Short()
		p.kv.Seed(t, azure.WithVaultKey(unrelated, p.keyName))

		// Action
		res := updateAzureKMS(t, tn, p.kmsID, map[string]any{"credential": p.credential(), "vaultBaseUrl": azureVaultURL(unrelated)})

		// Assert
		requireStatus(t, http.StatusBadRequest, res.StatusCode(), res.Body)
		require.Equal(t, before, storedAzureKMS(t, tn, p.kmsID))
		require.Equal(t, azureKeyedSecretValue, p.secretValue(t))
	})

	t.Run("should save new credentials while the key's current version has expired", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `Key Vault no longer wraps with an expired version and still unwraps with it. Replacing a client
			secret must not wait for a key rotation, so the new credentials only have to open the key a
			project already holds.`)

		// Setup
		tn := h.NewTenant(t)
		p := newAzureKeyedProject(t, tn)
		before := storedAzureKMS(t, tn, p.kmsID)
		p.kv.Seed(t, azure.ExpireVaultKeyVersion(p.vault, p.keyName, p.wrappedBy, time.Now().Add(-time.Hour)))
		p.clientSecret = "rotated-" + id.Nonce()
		p.entra.RegisterSecret(t, p.clientID, p.clientSecret)

		// Action
		res := updateAzureKMS(t, tn, p.kmsID, map[string]any{"credential": p.credential()})

		// Assert
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		require.NotEqual(t, before.CredentialsHash, storedAzureKMS(t, tn, p.kmsID).CredentialsHash)
		require.Equal(t, azureKeyedSecretValue, p.secretValue(t))
	})
}

func TestExternalKMS_AzureDelete(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should refuse to delete an Azure KMS through the AWS route and keep it", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		_, kmsID := newAzureKMS(t, tn)
		before := storedAzureKMS(t, tn, kmsID)

		// Action
		res, err := tn.Admin.API.DeleteAwsExternalKmsWithResponse(t.Context(), kmsID)

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusBadRequest, res.StatusCode(), res.Body)
		require.Equal(t, "KMS provider mismatch. Expected aws, got azure", apierr.Message(res.Body))
		require.Equal(t, before, storedAzureKMS(t, tn, kmsID))
	})
}
