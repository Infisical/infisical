//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/emaildomain/store"
	emaildomaintest "github.com/infisical/api/internal/domain/platform/emaildomain/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgres_Contract(t *testing.T) {
	db := pgtest.New(t)
	root, child, other := uuid.New(), uuid.New(), uuid.New()
	_, err := db.Primary().Exec(t.Context(), `INSERT INTO organizations(id,name,slug,"rootOrgId","parentOrgId")
		VALUES (@root,'Root','root',NULL,NULL),(@child,'Child','child',@root,@root),(@other,'Other','other',NULL,NULL)`,
		pgx.NamedArgs{"root": root, "child": child, "other": other})
	require.NoError(t, err)
	emaildomaintest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), pgtx.NewRunner(db, store.NewPostgres), root, child, other)
}
