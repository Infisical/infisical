//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certificateprofile/models"
	"github.com/infisical/api/internal/domain/certificates/certificateprofile/store"
	certificateprofiletest "github.com/infisical/api/internal/domain/certificates/certificateprofile/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	certificateprofiletest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), func(t *testing.T) certificateprofiletest.Fixture {
		t.Helper()
		org := pgtest.NewOrg(t, db)
		slug := "p-" + uuid.NewString()[:8]
		var projectID string
		if err := db.Primary().QueryRow(t.Context(),
			`INSERT INTO projects (name, slug, "orgId", type) VALUES ($1, $1, $2, 'cert-manager') RETURNING id`,
			slug, org).Scan(&projectID); err != nil {
			t.Fatalf("insert project: %v", err)
		}
		policy := models.PolicySummary{ProjectID: projectID, Name: "policy-" + slug}
		if err := db.Primary().QueryRow(t.Context(),
			`INSERT INTO pki_certificate_policies ("projectId", name) VALUES ($1, $2) RETURNING id`,
			projectID, policy.Name).Scan(&policy.ID); err != nil {
			t.Fatalf("insert policy: %v", err)
		}
		return certificateprofiletest.Fixture{
			OrgID: uuid.MustParse(org), ProjectID: projectID, Policy: policy,
			AddProfile: func(t *testing.T, r models.Record) {
				t.Helper()
				if _, err := db.Primary().Exec(t.Context(),
					`INSERT INTO pki_certificate_profiles (id, "projectId", "certificatePolicyId", slug, description,
						"enrollmentType", "issuerType", "externalConfigs", defaults, "createdAt", "updatedAt")
					 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
					r.ID, r.ProjectID, r.PolicyID, r.Slug, r.Description, string(r.EnrollmentType), string(r.IssuerType),
					r.ExternalConfigs, r.Defaults, r.CreatedAt, r.UpdatedAt); err != nil {
					t.Fatalf("insert profile: %v", err)
				}
			},
		}
	})
}
