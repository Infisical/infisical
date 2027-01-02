package foldercommittest_test

import (
	"testing"

	foldercommittest "github.com/infisical/api/internal/domain/secretsmanager/foldercommit/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	fake := foldercommittest.NewFakeStore()
	foldercommittest.RunStoreContract(t, fake, foldercommittest.FakeFixtures(fake))
}
