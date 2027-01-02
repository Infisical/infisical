//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/agentvault/agentproxyca/store"
	agentproxycatest "github.com/infisical/api/internal/domain/agentvault/agentproxyca/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStoreContract(t *testing.T) {
	db := pgtest.New(t)
	agentproxycatest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), func(t *testing.T) uuid.UUID {
		return uuid.MustParse(pgtest.NewOrg(t, db))
	})
}
