//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/userfederation/ldapconfig/store"
	ldapconfigtest "github.com/infisical/api/internal/domain/platform/userfederation/ldapconfig/testing"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func newGroup(t *testing.T, db pg.DB, orgID uuid.UUID, name string) uuid.UUID {
	t.Helper()
	var id uuid.UUID
	err := db.Primary().QueryRow(t.Context(),
		`INSERT INTO groups ("orgId", name, slug) VALUES ($1, $2, $2) RETURNING id`, orgID, name).Scan(&id)
	if err != nil {
		t.Fatal(err)
	}
	return id
}

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	orgA, orgB := uuid.MustParse(pgtest.NewOrg(t, db)), uuid.MustParse(pgtest.NewOrg(t, db))
	ldapconfigtest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), orgA, orgB,
		newGroup(t, db, orgA, "admins"), newGroup(t, db, orgA, "devs"))
}
