//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/projectaccessrequest/store"
	projectaccessrequesttest "github.com/infisical/api/internal/domain/platform/projectaccessrequest/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	projectaccessrequesttest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), func(t *testing.T) projectaccessrequesttest.Fixture {
		var f projectaccessrequesttest.Fixture
		f.ProjectID = pgtest.NewProject(t, db)
		if err := db.Primary().QueryRow(t.Context(), `SELECT "orgId" FROM projects WHERE id = $1`, f.ProjectID).Scan(&f.OrgID); err != nil {
			t.Fatal(err)
		}
		name := "user-" + uuid.NewString()
		if err := db.Primary().QueryRow(t.Context(),
			`INSERT INTO users (username, email, "authMethods") VALUES ($1, $1, '{email}') RETURNING id`, name).Scan(&f.UserID); err != nil {
			t.Fatal(err)
		}
		return f
	})
}
