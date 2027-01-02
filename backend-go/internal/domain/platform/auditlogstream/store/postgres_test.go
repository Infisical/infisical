//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/auditlogstream/store"
	auditlogstreamtest "github.com/infisical/api/internal/domain/platform/auditlogstream/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	newOrg := func(t *testing.T) uuid.UUID {
		t.Helper()
		id := uuid.New()
		_, err := db.Primary().Exec(t.Context(), `INSERT INTO organizations (id, name, slug) VALUES ($1, 'Acme', $2)`, id, "acme-"+id.String())
		require.NoError(t, err)
		return id
	}
	auditlogstreamtest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), newOrg)
}
