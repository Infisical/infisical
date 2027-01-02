//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/domain/platform/appconnproviders/store"
	appconnproviderstest "github.com/infisical/api/internal/domain/platform/appconnproviders/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	seed := func(t *testing.T, rec models.Record) models.Record {
		t.Helper()
		rec.OrgID = uuid.MustParse(pgtest.NewOrg(t, db))
		err := db.Primary().QueryRow(t.Context(), `
			INSERT INTO app_connections (name, app, method, "orgId", "encryptedCredentials")
			VALUES (@name, @app, @method, @orgId, @credentials) RETURNING id`,
			pgx.NamedArgs{"name": rec.Name, "app": string(rec.App), "method": rec.Method, "orgId": rec.OrgID, "credentials": rec.EncryptedCredentials},
		).Scan(&rec.ID)
		if err != nil {
			t.Fatal(err)
		}
		return rec
	}
	appconnproviderstest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), seed)
}
