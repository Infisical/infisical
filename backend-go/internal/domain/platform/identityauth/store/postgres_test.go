//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/identityauth/store"
	identityauthtest "github.com/infisical/api/internal/domain/platform/identityauth/testing"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func newIdentity(db pg.DB) func(t *testing.T) uuid.UUID {
	return func(t *testing.T) uuid.UUID {
		t.Helper()
		var id uuid.UUID
		if err := db.Primary().QueryRow(t.Context(),
			`INSERT INTO identities (name, "orgId") VALUES ('contract', $1) RETURNING id`, pgtest.NewOrg(t, db)).Scan(&id); err != nil {
			t.Fatalf("insert identity: %v", err)
		}
		return id
	}
}

func TestPostgresStores_Contract(t *testing.T) {
	db := pgtest.New(t)
	conn, identity := pgtx.PoolConn(db), newIdentity(db)
	t.Run("aws", func(t *testing.T) {
		identityauthtest.RunStoreContract(t, store.NewAWS(conn), identityauthtest.AWSFixture, identity)
	})
	t.Run("gcp", func(t *testing.T) {
		identityauthtest.RunStoreContract(t, store.NewGCP(conn), identityauthtest.GCPFixture, identity)
	})
	t.Run("azure", func(t *testing.T) {
		identityauthtest.RunStoreContract(t, store.NewAzure(conn), identityauthtest.AzureFixture, identity)
	})
	t.Run("alicloud", func(t *testing.T) {
		identityauthtest.RunStoreContract(t, store.NewAliCloud(conn), identityauthtest.AliCloudFixture, identity)
	})
	t.Run("oci", func(t *testing.T) {
		identityauthtest.RunStoreContract(t, store.NewOCI(conn), identityauthtest.OCIFixture, identity)
	})
	t.Run("jwt", func(t *testing.T) {
		identityauthtest.RunStoreContract(t, store.NewJWT(conn), identityauthtest.JWTFixture, identity)
	})
	t.Run("oidc", func(t *testing.T) {
		identityauthtest.RunStoreContract(t, store.NewOIDC(conn), identityauthtest.OIDCFixture, identity)
	})
	t.Run("tls-cert", func(t *testing.T) {
		identityauthtest.RunStoreContract(t, store.NewTLSCert(conn), identityauthtest.TLSCertFixture, identity)
	})
	t.Run("spiffe", func(t *testing.T) {
		identityauthtest.RunStoreContract(t, store.NewSPIFFE(conn), identityauthtest.SPIFFEFixture, identity)
		identityauthtest.RunSPIFFECachedBundleContract(t, store.NewSPIFFE(conn), identity)
	})
	t.Run("ldap", func(t *testing.T) {
		identityauthtest.RunStoreContract(t, store.NewLDAP(conn), identityauthtest.LDAPFixture, identity)
	})
	t.Run("kubernetes", func(t *testing.T) {
		identityauthtest.RunStoreContract(t, store.NewKubernetes(conn), identityauthtest.KubernetesFixture, identity)
	})
}
