//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/acme/store"
	acmetest "github.com/infisical/api/internal/domain/certificates/acme/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	acmetest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), func(t *testing.T) acmetest.Profile {
		projectID := pgtest.NewProject(t, db)
		var policyID, profileID uuid.UUID
		if err := db.Primary().QueryRow(t.Context(),
			`INSERT INTO pki_certificate_policies ("projectId", name) VALUES ($1, $2) RETURNING id`, projectID, "policy-"+uuid.NewString()).Scan(&policyID); err != nil {
			t.Fatal(err)
		}
		if err := db.Primary().QueryRow(t.Context(), `
			INSERT INTO pki_certificate_profiles ("projectId", "certificatePolicyId", slug, "enrollmentType")
			VALUES ($1, $2, $3, 'acme') RETURNING id`, projectID, policyID, "profile-"+uuid.NewString()[:8]).Scan(&profileID); err != nil {
			t.Fatal(err)
		}
		return acmetest.Profile{ID: profileID, ProjectID: projectID}
	})
}
