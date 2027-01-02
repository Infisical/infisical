//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/trustedip/store"
	trustediptest "github.com/infisical/api/internal/domain/platform/trustedip/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgres_Contract(t *testing.T) {
	db := pgtest.New(t)
	root, project, other := uuid.New(), uuid.New().String(), uuid.New().String()
	_, err := db.Primary().Exec(t.Context(), `INSERT INTO organizations(id,name,slug) VALUES (@id,'Root',@slug)`,
		pgx.NamedArgs{"id": root, "slug": root.String()})
	require.NoError(t, err)
	_, err = db.Primary().Exec(t.Context(), `INSERT INTO projects(id,name,slug,"orgId",type)
		VALUES (@id,'Trusted IP project',@id,@org,'secret-manager'),(@other,'Other project',@other,@org,'secret-manager')`,
		pgx.NamedArgs{"id": project, "other": other, "org": root})
	require.NoError(t, err)
	trustediptest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), project, other)
}
