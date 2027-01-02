package granttest_test

import (
	"testing"

	granttest "github.com/infisical/api/internal/domain/agentvault/grant/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	fake := granttest.NewFakeStore()
	granttest.RunStoreContract(t, fake, fake)
}
