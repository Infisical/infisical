package orgintegration_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/azure"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/secretmanager"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/infra/fakenet"
	"github.com/Infisical/infisical/tests/internal/spec"
	"github.com/stretchr/testify/require"
)

// The external KMS in these tests is an Azure Key Vault key because that is the provider
// the shared stack can reach with per-test credentials. What they claim holds for a
// project on any external KMS, except where a test names key versions, which only
// Azure's wrapped keys carry.
func TestProjectKMS_ExternalKey(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should keep a secret readable when its project switches to an external KMS", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `The switch is read back from the project because the update's own answer reports whether the
			key the project had before was external.`)

		// Setup
		tn := h.NewTenant(t)
		az, kmsID := newAzureKMS(t, tn)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		secretmanager.CreateSecret(t, proj, "dev", "TOKEN", "value")
		mark := az.kv.Mark(t)

		// Action
		res, err := tn.Admin.API.UpdateProjectKmsKeyWithBodyWithResponse(t.Context(), proj.ID, "application/json",
			jsonBody(t, map[string]any{"kms": externalKMSChoice(kmsID)}))

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		key, err := tn.Admin.API.GetProjectKmsKeyWithResponse(t.Context(), proj.ID)
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, key.StatusCode(), key.Body)
		require.Equal(t, kmsID, key.JSON200.SecretManagerKmsKey.Id)
		require.True(t, key.JSON200.SecretManagerKmsKey.IsExternal)
		require.Equal(t, "value", secretmanager.GetSecret(t, proj, "dev", "TOKEN").Value)
		az.kv.ExpectEvent[azure.VaultKeyWrapped](t, func(e azure.VaultKeyWrapped) bool {
			return e.Vault == az.vault && e.Name == az.keyName
		}, fakenet.Since(mark))
	})

	t.Run("should unwrap with the version that wrapped the project key after the vault key is rotated", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `Key Vault's ciphertext does not name the key version, and a request that names none uses the
			newest. Only the version that wrapped a project's key opens it, so it has to be stored with it.`)

		// Setup
		tn := h.NewTenant(t)
		p := newAzureKeyedProject(t, tn)
		p.kv.Seed(t, azure.RotateVaultKey(p.vault, p.keyName))
		mark := p.kv.Mark(t)

		// Action
		value := p.secretValue(t)

		// Assert
		require.Equal(t, azureKeyedSecretValue, value)
		p.kv.ExpectEvent[azure.VaultKeyUnwrapped](t, func(e azure.VaultKeyUnwrapped) bool {
			return e.Version == p.wrappedBy
		}, fakenet.Since(mark))
	})

	t.Run("should answer a readable refusal while Key Vault denies the unwrap and read again once it is allowed", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `Any project member can hit this, so the answer says who has to act and gives the facts Azure
			support asks for, and names neither the vault, the key nor the application.`)

		// Setup
		tn := h.NewTenant(t)
		p := newAzureKeyedProject(t, tn)
		member := p.proj.NewMachineIdentity(t, fixture.WithRoles("member"))
		p.kv.Seed(t, azure.DenyVaultAction(p.vault, azure.VaultKeysUnwrap))

		// Action
		res, err := member.API.GetSecretByNameV4WithResponse(t.Context(), "TOKEN", &api.GetSecretByNameV4Params{
			ProjectId: p.proj.ID, Environment: new("dev"), SecretPath: new("/"),
			ViewSecretValue: new(api.GetSecretByNameV4ParamsViewSecretValue("true")),
		})

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusConflict, res.StatusCode(), res.Body)
		require.Equal(t, "ExternalKmsRefused", jsonAt(t, res.Body, "error"))
		require.Contains(t, string(res.Body), "key version "+p.wrappedBy)
		for what, value := range map[string]string{
			"the vault": p.vault, "the key": p.keyName, "the client ID": p.clientID, "the tenant ID": p.tenantID,
			"the client secret": p.clientSecret, "the access token": "azure-" + p.clientID,
		} {
			require.NotContainsf(t, string(res.Body), value, "the refusal names %s", what)
		}
		p.kv.Seed(t, azure.AllowVaultAction(p.vault, azure.VaultKeysUnwrap))
		require.Equal(t, azureKeyedSecretValue, secretmanager.GetSecret(t, p.proj, "dev", "TOKEN", secretmanager.As(member)).Value)
	})

	t.Run("should wrap the project key with the current version when the project switches to the Infisical KMS and back", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		p := newAzureKeyedProject(t, tn)
		p.kv.Seed(t, azure.RotateVaultKey(p.vault, p.keyName))
		switchProjectKMS(t, p.proj, map[string]any{"type": "internal"})
		mark := p.kv.Mark(t)

		// Action
		switchProjectKMS(t, p.proj, externalKMSChoice(p.kmsID))

		// Assert
		rewrapped := p.kv.ExpectEvent[azure.VaultKeyWrapped](t, nil, fakenet.Since(mark))
		require.NotEqual(t, p.wrappedBy, rewrapped.Version)
		p.kv.Seed(t, azure.DisableVaultKeyVersion(p.vault, p.keyName, p.wrappedBy))
		require.Equal(t, azureKeyedSecretValue, p.secretValue(t))
	})
}
