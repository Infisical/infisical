//go:build integration

package store_test

import (
	"testing"

	"github.com/infisical/api/internal/domain/platform/identityauthtemplate/store"
	identityauthtemplatetest "github.com/infisical/api/internal/domain/platform/identityauthtemplate/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	conn := pgtx.PoolConn(db)
	identityauthtemplatetest.RunStoreContract(t, store.NewPostgres(conn), store.NewPostgresLinks(conn), identityauthtemplatetest.Fixtures{
		NewOrg: func(t *testing.T) string { return pgtest.NewOrg(t, db) },
		LinkedOIDC: func(t *testing.T, orgID, templateID, name string) string {
			t.Helper()
			var id string
			if err := db.Primary().QueryRow(t.Context(), `INSERT INTO identities (name, "orgId") VALUES ($1, $2) RETURNING id::text`, name, orgID).Scan(&id); err != nil {
				t.Fatal(err)
			}
			if _, err := db.Primary().Exec(t.Context(), `INSERT INTO identity_oidc_auths ("identityId", "accessTokenTrustedIps", "oidcDiscoveryUrl", "boundIssuer", "boundAudiences", "boundClaims", "templateId")
				VALUES ($1, '[]', 'https://old.example.com', 'old', '', '{}', $2)`, id, templateID); err != nil {
				t.Fatal(err)
			}
			return id
		},
	})
}
