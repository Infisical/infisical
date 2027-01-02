//go:build integration

package store_test

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/incidentcontacts/store"
	incidentcontactstest "github.com/infisical/api/internal/domain/platform/incidentcontacts/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	incidentcontactstest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), incidentcontactstest.Fixtures{
		NewOrg: func(t *testing.T) uuid.UUID { return uuid.MustParse(pgtest.NewOrg(t, db)) },
		NewSubOrg: func(t *testing.T, rootOrgID uuid.UUID) uuid.UUID {
			subOrgID := uuid.MustParse(pgtest.NewOrg(t, db))
			_, err := db.Primary().Exec(context.Background(),
				`UPDATE organizations SET "rootOrgId" = $1, "parentOrgId" = $1 WHERE id = $2`, rootOrgID, subOrgID)
			require.NoError(t, err)
			return subOrgID
		},
	})
}
