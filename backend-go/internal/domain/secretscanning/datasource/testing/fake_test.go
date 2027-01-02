package datasourcetest_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretscanning/datasource/store"
	datasourcetest "github.com/infisical/api/internal/domain/secretscanning/datasource/testing"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestFakeStore_Contract(t *testing.T) {
	f := datasourcetest.NewFakeStore()
	datasourcetest.RunStoreContract(t, f, pgtx.NewInMemoryRunner[store.Store](f, f.Snapshot), f, func(*testing.T) string { return uuid.NewString() })
}
