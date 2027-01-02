//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certificatetemplate/store"
	certificatetemplatetest "github.com/infisical/api/internal/domain/certificates/certificatetemplate/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	certificatetemplatetest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), func(t *testing.T) certificatetemplatetest.Fixtures {
		t.Helper()
		ctx := t.Context()
		fx := certificatetemplatetest.Fixtures{ProjectID: pgtest.NewProject(t, db), CAName: "ca-" + uuid.NewString()[:8], CAFriendlyName: "Example CA"}
		if err := db.Primary().QueryRow(ctx,
			`INSERT INTO certificate_authorities ("projectId", status, name) VALUES ($1, 'active', $2) RETURNING id::text`,
			fx.ProjectID, fx.CAName).Scan(&fx.CAID); err != nil {
			t.Fatalf("insert ca: %v", err)
		}
		if _, err := db.Primary().Exec(ctx,
			`INSERT INTO internal_certificate_authorities ("caId", type, "friendlyName", organization, ou, country, province, locality, "commonName", dn, "keyAlgorithm")
			 VALUES ($1, 'root', $2, 'o', 'ou', 'US', 'p', 'l', 'cn', 'CN=cn', 'RSA_2048')`, fx.CAID, fx.CAFriendlyName); err != nil {
			t.Fatalf("insert internal ca: %v", err)
		}
		return fx
	})
}
