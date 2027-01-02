//go:build integration

package store_test

import (
	"testing"

	"github.com/infisical/api/internal/domain/pam/accounttemplate/store"
	accounttemplatetest "github.com/infisical/api/internal/domain/pam/accounttemplate/testing"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func newPamProject(t *testing.T, db pg.DB) string {
	t.Helper()
	var id string
	if err := db.Primary().QueryRow(t.Context(),
		`INSERT INTO projects (name, slug, "orgId", type) VALUES ($1, $1, $2, 'pam') RETURNING id`,
		"pam-"+t.Name(), pgtest.NewOrg(t, db)).Scan(&id); err != nil {
		t.Fatalf("newPamProject: %v", err)
	}
	return id
}

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	accounttemplatetest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), func(t *testing.T) string { return newPamProject(t, db) })
}
