package datasourcetest_test

import (
	"testing"

	"github.com/google/uuid"

	datasourcetest "github.com/infisical/api/internal/domain/secretscanning/datasource/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	f := datasourcetest.NewFakeStore()
	datasourcetest.RunStoreContract(t, f, f, func(*testing.T) string { return uuid.NewString() })
}
