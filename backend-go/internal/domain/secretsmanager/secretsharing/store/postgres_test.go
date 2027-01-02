//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsharing/store"
	secretsharingtest "github.com/infisical/api/internal/domain/secretsmanager/secretsharing/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	orgID := uuid.MustParse(pgtest.NewOrg(t, db))
	userID := uuid.New()
	if _, err := db.Primary().Exec(t.Context(), `INSERT INTO users (id, email, username) VALUES ($1, $2, $2)`,
		userID, userID.String()+"@example.com"); err != nil {
		t.Fatal(err)
	}
	secretsharingtest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), secretsharingtest.Fixtures{OrgID: orgID, UserID: userID})
}
