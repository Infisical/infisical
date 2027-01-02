//go:build integration

package store_test

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/certificates/certauthority/store"
	certauthoritytest "github.com/infisical/api/internal/domain/certificates/certauthority/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	certauthoritytest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), func(t *testing.T) certauthoritytest.Fixture {
		projectID := pgtest.NewProject(t, db)
		var orgID uuid.UUID
		if err := db.Primary().QueryRow(context.Background(), `SELECT "orgId" FROM projects WHERE id = @id`,
			pgx.NamedArgs{"id": projectID}).Scan(&orgID); err != nil {
			t.Fatal(err)
		}
		var connectionID uuid.UUID
		if err := db.Primary().QueryRow(context.Background(), `
			INSERT INTO app_connections (name, app, method, "encryptedCredentials", "orgId")
			VALUES ('ca-signing', 'adcs', 'username-password', '\x00', @orgId) RETURNING id`,
			pgx.NamedArgs{"orgId": orgID}).Scan(&connectionID); err != nil {
			t.Fatal(err)
		}
		return certauthoritytest.Fixture{ProjectID: projectID, OrgID: orgID, AppConnectionID: connectionID}
	})
}
