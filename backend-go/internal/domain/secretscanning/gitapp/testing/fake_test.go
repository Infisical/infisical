package gitapptest_test

import (
	"testing"

	"github.com/google/uuid"

	gitapptest "github.com/infisical/api/internal/domain/secretscanning/gitapp/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	f := gitapptest.NewFakeStore()
	gitapptest.RunStoreContract(t, f, f, func(*testing.T) uuid.UUID { return uuid.New() })
}
