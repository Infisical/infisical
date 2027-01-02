//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/auditlogsettings/store"
	auditlogsettingstest "github.com/infisical/api/internal/domain/platform/auditlogsettings/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	auditlogsettingstest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), auditlogsettingstest.Fixtures{
		NewOrganization: func(t *testing.T, usesNewPrivilegeSystem bool) string {
			t.Helper()
			id := uuid.NewString()
			_, err := db.Primary().Exec(t.Context(),
				`INSERT INTO organizations (id, name, slug, "shouldUseNewPrivilegeSystem") VALUES ($1, 'Acme', $2, $3)`,
				id, "acme-"+id, usesNewPrivilegeSystem)
			require.NoError(t, err)
			return id
		},
		NewProject: func(t *testing.T, orgID, name string) string {
			t.Helper()
			id := uuid.NewString()
			_, err := db.Primary().Exec(t.Context(),
				`INSERT INTO projects (id, name, slug, "orgId", type) VALUES ($1, $2, $3, $4, 'secret-manager')`,
				id, name, "p-"+id, orgID)
			require.NoError(t, err)
			return id
		},
	})
}
