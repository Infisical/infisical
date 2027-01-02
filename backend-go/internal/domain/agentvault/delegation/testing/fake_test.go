package delegationtest_test

import (
	"testing"

	delegationtest "github.com/infisical/api/internal/domain/agentvault/delegation/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	fake := delegationtest.NewFakeStore()
	delegationtest.RunStoreContract(t, fake, fake)
}
