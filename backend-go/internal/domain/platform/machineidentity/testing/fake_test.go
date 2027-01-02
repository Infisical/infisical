package machineidentitytest_test

import (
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
