//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/userfederation/scimtoken/store"
	scimtokentest "github.com/infisical/api/internal/domain/platform/userfederation/scimtoken/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStores_Contract(t *testing.T) {
	db := pgtest.New(t)
	conn := pgtx.PoolConn(db)
	newOrg := func(t *testing.T) uuid.UUID { return uuid.MustParse(pgtest.NewOrg(t, db)) }
	scimtokentest.RunTokenStoreContract(t, store.NewTokenStore(conn), newOrg)
	scimtokentest.RunEventStoreContract(t, store.NewEventStore(conn), newOrg)
}
