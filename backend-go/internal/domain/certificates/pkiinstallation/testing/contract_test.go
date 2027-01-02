package testing_test

import (
	"testing"

	pkiinstallationtest "github.com/infisical/api/internal/domain/certificates/pkiinstallation/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	fake := pkiinstallationtest.NewFakeStore()
	pkiinstallationtest.RunStoreContract(t, fake, pkiinstallationtest.FakeSeeder{Store: fake})
}
