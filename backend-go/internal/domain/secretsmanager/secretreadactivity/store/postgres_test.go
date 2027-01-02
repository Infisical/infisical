//go:build integration

package store_test

import (
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/secretsmanager/secretreadactivity/store"
	secretreadactivitytest "github.com/infisical/api/internal/domain/secretsmanager/secretreadactivity/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	s := store.NewPostgres(pgtx.PoolConn(db))
	if _, err := s.CreateMonthlyPartitions(t.Context(), time.Now(), 4); err != nil {
		t.Fatal(err)
	}
	secretreadactivitytest.RunStoreContract(t, s)
}
