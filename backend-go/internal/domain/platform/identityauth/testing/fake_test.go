package identityauthtest

import (
	"testing"

	"github.com/google/uuid"
)

func anyIdentity(*testing.T) string { return uuid.NewString() }

func TestFakeStores_Contract(t *testing.T) {
	t.Run("aws", func(t *testing.T) { RunStoreContract(t, NewFakeAWSStore(), AWSFixture, anyIdentity) })
	t.Run("gcp", func(t *testing.T) { RunStoreContract(t, NewFakeGCPStore(), GCPFixture, anyIdentity) })
	t.Run("azure", func(t *testing.T) { RunStoreContract(t, NewFakeAzureStore(), AzureFixture, anyIdentity) })
	t.Run("alicloud", func(t *testing.T) { RunStoreContract(t, NewFakeAliCloudStore(), AliCloudFixture, anyIdentity) })
	t.Run("oci", func(t *testing.T) { RunStoreContract(t, NewFakeOCIStore(), OCIFixture, anyIdentity) })
	t.Run("jwt", func(t *testing.T) { RunStoreContract(t, NewFakeJWTStore(), JWTFixture, anyIdentity) })
	t.Run("oidc", func(t *testing.T) { RunStoreContract(t, NewFakeOIDCStore(), OIDCFixture, anyIdentity) })
	t.Run("tls-cert", func(t *testing.T) { RunStoreContract(t, NewFakeTLSCertStore(), TLSCertFixture, anyIdentity) })
	t.Run("spiffe", func(t *testing.T) {
		RunStoreContract(t, NewFakeSPIFFEStore(), SPIFFEFixture, anyIdentity)
		RunSPIFFECachedBundleContract(t, NewFakeSPIFFEStore(), anyIdentity)
	})
	t.Run("ldap", func(t *testing.T) { RunStoreContract(t, NewFakeLDAPStore(), LDAPFixture, anyIdentity) })
	t.Run("kubernetes", func(t *testing.T) {
		RunStoreContract(t, NewFakeKubernetesStore(), KubernetesFixture, anyIdentity)
	})
}
