package identitylistingtest_test

import (
	"testing"

	identitylistingtest "github.com/infisical/api/internal/domain/platform/identitylisting/testing"
)

func TestFakeStoreContract(t *testing.T) {
	store := identitylistingtest.NewFakeStore()
	identitylistingtest.RunStoreContract(t, store, identitylistingtest.FakeSeeder{Store: store})
}
