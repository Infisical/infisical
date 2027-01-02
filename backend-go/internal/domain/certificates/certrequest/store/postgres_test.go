//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certrequest/store"
	certrequesttest "github.com/infisical/api/internal/domain/certificates/certrequest/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	certrequesttest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), func(t *testing.T) certrequesttest.Fixture {
		t.Helper()
		project := pgtest.NewProject(t, db)
		return certrequesttest.Fixture{ProjectID: project, AddMetadata: func(t *testing.T, id uuid.UUID, key, value string) {
			t.Helper()
			if _, err := db.Primary().Exec(t.Context(), `INSERT INTO resource_metadata (key, value, "certificateRequestId", "orgId")
				SELECT $2, $3, $1, p."orgId" FROM projects p WHERE p.id = $4`, id, key, value, project); err != nil {
				t.Fatalf("add metadata: %v", err)
			}
		}}
	})
}
