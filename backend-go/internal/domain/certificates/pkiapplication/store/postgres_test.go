//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkiapplication/store"
	pkiapplicationtest "github.com/infisical/api/internal/domain/certificates/pkiapplication/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	insert := func(t *testing.T, query string, args ...any) string {
		t.Helper()
		var id string
		if err := db.Primary().QueryRow(t.Context(), query, args...).Scan(&id); err != nil {
			t.Fatalf("%s: %v", query, err)
		}
		return id
	}
	pkiapplicationtest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), pkiapplicationtest.Fixtures{
		NewProject: func(t *testing.T) (string, uuid.UUID) {
			org := pgtest.NewOrg(t, db)
			slug := "cm-" + uuid.NewString()
			project := insert(t, `INSERT INTO projects (name, slug, "orgId", type) VALUES ($1, $1, $2, 'certificate-manager') RETURNING id`, slug, org)
			return project, uuid.MustParse(org)
		},
		NewProfile: func(t *testing.T, project, slug string) uuid.UUID {
			policy := insert(t, `INSERT INTO pki_certificate_policies ("projectId", name) VALUES ($1, $2) RETURNING id::text`, project, "policy-"+uuid.NewString())
			return uuid.MustParse(insert(t, `INSERT INTO pki_certificate_profiles ("projectId", "certificatePolicyId", slug, "enrollmentType")
				VALUES ($1, $2, $3, 'api') RETURNING id::text`, project, policy, slug))
		},
		NewUser: func(t *testing.T) uuid.UUID {
			return uuid.MustParse(insert(t, `INSERT INTO users (username) VALUES ($1) RETURNING id::text`, "user-"+uuid.NewString()))
		},
	})
}
