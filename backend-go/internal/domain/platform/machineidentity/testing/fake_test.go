package machineidentitytest_test

import (
	"github.com/infisical/api/internal/platform/auth"
	"testing"
	"time"

	"github.com/google/uuid"

	machineidentitytest "github.com/infisical/api/internal/domain/platform/machineidentity/testing"
)

func TestFakeStores_Contract(t *testing.T) {
	identities := machineidentitytest.NewFakeIdentityStore()
	machineidentitytest.RunStoreContract(t, machineidentitytest.Stores{
		Identities:   identities,
		AccessTokens: machineidentitytest.NewFakeAccessTokenStore(identities, time.Now),
		Revocations:  machineidentitytest.NewFakeRevocationStore(time.Now),
	}, func(*testing.T) string { return uuid.NewString() })
}

func TestFakeAuthMethodStores_Contract(t *testing.T) {
	secrets := machineidentitytest.NewFakeClientSecretStore(time.Now)
	identities := machineidentitytest.NewFakeIdentityStore()
	tokenAuths := machineidentitytest.NewFakeTokenAuthStore()
	universalAuths := machineidentitytest.NewFakeUniversalAuthStore(secrets)
	identities.ReportAuthMethod(auth.IdentityAuthMethodUniversal, universalAuths.Has)
	identities.ReportAuthMethod(auth.IdentityAuthMethodToken, tokenAuths.Has)
	machineidentitytest.RunAuthMethodStoreContract(t, machineidentitytest.AuthMethodStores{
		Identities:     identities,
		TokenAuths:     tokenAuths,
		UniversalAuths: universalAuths,
		ClientSecrets:  secrets,
	}, func(*testing.T) string { return uuid.NewString() })
}
