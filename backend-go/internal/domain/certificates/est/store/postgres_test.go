//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/est/store"
	esttest "github.com/infisical/api/internal/domain/certificates/est/testing"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type fixtures struct{ db pg.DB }

func (f fixtures) insert(t *testing.T, query string, args ...any) uuid.UUID {
	t.Helper()
	var id uuid.UUID
	if err := f.db.Primary().QueryRow(t.Context(), query, args...).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

func (f fixtures) estConfig(t *testing.T, hash string) *uuid.UUID {
	if hash == "" {
		return nil
	}
	id := f.insert(t, `INSERT INTO pki_est_enrollment_configs ("hashedPassphrase") VALUES ($1) RETURNING id`, hash)
	return &id
}

func (f fixtures) Profile(t *testing.T, enrollmentType, hash string) (uuid.UUID, string) {
	projectID := pgtest.NewProject(t, f.db)
	policyID := f.insert(t, `INSERT INTO pki_certificate_policies ("projectId", name) VALUES ($1, $2) RETURNING id`, projectID, "policy-"+uuid.NewString())
	id := f.insert(t, `
		INSERT INTO pki_certificate_profiles ("projectId", "certificatePolicyId", slug, "enrollmentType", "estConfigId")
		VALUES ($1, $2, $3, $4, $5) RETURNING id`, projectID, policyID, "profile-"+uuid.NewString()[:8], enrollmentType, f.estConfig(t, hash))
	return id, projectID
}

func (f fixtures) Binding(t *testing.T, profileID uuid.UUID, hash string) uuid.UUID {
	var projectID string
	if err := f.db.Primary().QueryRow(t.Context(), `SELECT "projectId" FROM pki_certificate_profiles WHERE id = $1`, profileID).Scan(&projectID); err != nil {
		t.Fatal(err)
	}
	appID := f.insert(t, `INSERT INTO pki_applications ("projectId", name) VALUES ($1, $2) RETURNING id`, projectID, "app-"+uuid.NewString()[:8])
	f.insert(t, `INSERT INTO pki_application_profiles ("applicationId", "profileId", "estConfigId") VALUES ($1, $2, $3) RETURNING id`,
		appID, profileID, f.estConfig(t, hash))
	return appID
}

func (f fixtures) Template(t *testing.T, hash string, enabled bool) (uuid.UUID, string) {
	projectID := pgtest.NewProject(t, f.db)
	caID := f.insert(t, `INSERT INTO certificate_authorities ("projectId", status, name) VALUES ($1, 'active', $2) RETURNING id`, projectID, "ca-"+uuid.NewString()[:8])
	id := f.insert(t, `
		INSERT INTO certificate_templates ("caId", name, "commonName", "subjectAlternativeName", ttl)
		VALUES ($1, $2, '.*', '.*', '1d') RETURNING id`, caID, "template-"+uuid.NewString()[:8])
	if hash != "" {
		f.insert(t, `
			INSERT INTO certificate_template_est_configs ("certificateTemplateId", "hashedPassphrase", "isEnabled")
			VALUES ($1, $2, $3) RETURNING id`, id, hash, enabled)
	}
	return id, projectID
}

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	esttest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), fixtures{db: db})
}
