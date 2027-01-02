//go:build integration

package store_test

import (
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkicollection/store"
	pkicollectiontest "github.com/infisical/api/internal/domain/certificates/pkicollection/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	pkicollectiontest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), func(t *testing.T) pkicollectiontest.Fixtures {
		t.Helper()
		ctx := t.Context()
		projectID := pgtest.NewProject(t, db)
		fx := pkicollectiontest.Fixtures{ProjectID: projectID}
		if err := db.Primary().QueryRow(ctx,
			`INSERT INTO certificate_authorities ("projectId", status, name) VALUES ($1, 'active', $2) RETURNING id`,
			projectID, "ca-"+uuid.NewString()[:8]).Scan(&fx.CAID); err != nil {
			t.Fatalf("insert ca: %v", err)
		}
		for i := range fx.CertIDs {
			if err := db.Primary().QueryRow(ctx,
				`INSERT INTO certificates ("projectId", status, "serialNumber", "friendlyName", "commonName", "notBefore", "notAfter")
				 VALUES ($1, 'active', $2, 'cert', 'cert', $3, $3) RETURNING id`,
				projectID, uuid.NewString(), time.Now()).Scan(&fx.CertIDs[i]); err != nil {
				t.Fatalf("insert certificate: %v", err)
			}
		}
		return fx
	})
}
