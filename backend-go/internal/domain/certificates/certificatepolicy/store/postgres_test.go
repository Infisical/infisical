//go:build integration

package store_test

import (
	"encoding/json"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certificatepolicy/store"
	certificatepolicytest "github.com/infisical/api/internal/domain/certificates/certificatepolicy/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	certificatepolicytest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), func(t *testing.T) certificatepolicytest.Fixture {
		t.Helper()
		org := pgtest.NewOrg(t, db)
		var projectID string
		slug := "p-" + uuid.NewString()[:8]
		if err := db.Primary().QueryRow(t.Context(),
			`INSERT INTO projects (name, slug, "orgId", type) VALUES ($1, $1, $2, 'cert-manager') RETURNING id`,
			slug, org).Scan(&projectID); err != nil {
			t.Fatalf("insert project: %v", err)
		}
		return certificatepolicytest.Fixture{
			OrgID:     uuid.MustParse(org),
			ProjectID: projectID,
			AddProfile: func(t *testing.T, policyID uuid.UUID, p store.BoundProfile) {
				t.Helper()
				sans := make([]map[string]string, len(p.DefaultSANs))
				for i, san := range p.DefaultSANs {
					sans[i] = map[string]string{"type": string(san.Type), "value": san.Value}
				}
				defaults := map[string]any{"subjectAltNames": sans}
				if p.DeclaresCustomExtensions {
					defaults["customExtensions"] = []map[string]string{{"oid": "1.2.3.4", "value": "x"}}
				}
				raw, err := json.Marshal(defaults)
				if err != nil {
					t.Fatal(err)
				}
				if _, err := db.Primary().Exec(t.Context(),
					`INSERT INTO pki_certificate_profiles ("projectId", "certificatePolicyId", slug, "enrollmentType", defaults)
					 VALUES ($1, $2, $3, 'api', $4)`, projectID, policyID, p.Slug, raw); err != nil {
					t.Fatalf("insert profile: %v", err)
				}
			},
		}
	})
}
