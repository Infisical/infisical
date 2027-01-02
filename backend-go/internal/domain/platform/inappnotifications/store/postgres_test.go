//go:build integration

package store_test

import (
	"fmt"
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/platform/inappnotifications/store"
	inappnotificationstest "github.com/infisical/api/internal/domain/platform/inappnotifications/testing"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func newUser(t *testing.T, db pg.DB) string {
	t.Helper()
	var id string
	username := fmt.Sprintf("user-%d@example.com", time.Now().UnixNano())
	if err := db.Primary().QueryRow(t.Context(),
		`INSERT INTO users (username, email) VALUES ($1, $1) RETURNING id::text`, username).Scan(&id); err != nil {
		t.Fatalf("newUser: %v", err)
	}
	return id
}

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	tx := pgtx.NewRunner(db, func(conn pgtx.Conn) store.Store { return store.NewPostgres(conn) })
	// The primary reads what the contract just wrote; the test database has no replica lag to hide.
	inappnotificationstest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), tx, inappnotificationstest.Fixtures{
		NewUser: func(t *testing.T) string { return newUser(t, db) },
		NewOrg:  func(t *testing.T) string { return pgtest.NewOrg(t, db) },
	})
}
