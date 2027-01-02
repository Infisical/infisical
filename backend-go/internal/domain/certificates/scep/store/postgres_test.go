//go:build integration

package store_test

import (
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/scep/store"
	sceptest "github.com/infisical/api/internal/domain/certificates/scep/testing"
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

func (f fixtures) config(t *testing.T, withConfig, allowRenewal bool) *uuid.UUID {
	if !withConfig {
		return nil
	}
	id := f.insert(t, `
		INSERT INTO pki_scep_enrollment_configs ("encryptedRaPrivateKey", "raCertificate", "raCertExpiresAt", "allowCertBasedRenewal")
		VALUES ($1, 'cert', $2, $3) RETURNING id`, []byte("key"), time.Now().Add(time.Hour), allowRenewal)
	return &id
}

func (f fixtures) Profile(t *testing.T, enrollmentType string, withConfig, allowRenewal bool) (uuid.UUID, string) {
	projectID := pgtest.NewProject(t, f.db)
	policyID := f.insert(t, `INSERT INTO pki_certificate_policies ("projectId", name) VALUES ($1, $2) RETURNING id`, projectID, "policy-"+uuid.NewString())
	id := f.insert(t, `
		INSERT INTO pki_certificate_profiles ("projectId", "certificatePolicyId", slug, "enrollmentType", "scepConfigId")
		VALUES ($1, $2, $3, $4, $5) RETURNING id`, projectID, policyID, "profile-"+uuid.NewString()[:8], enrollmentType, f.config(t, withConfig, allowRenewal))
	return id, projectID
}

func (f fixtures) Binding(t *testing.T, profileID uuid.UUID, withConfig bool) uuid.UUID {
	var projectID string
	if err := f.db.Primary().QueryRow(t.Context(), `SELECT "projectId" FROM pki_certificate_profiles WHERE id = $1`, profileID).Scan(&projectID); err != nil {
		t.Fatal(err)
	}
	appID := f.insert(t, `INSERT INTO pki_applications ("projectId", name) VALUES ($1, $2) RETURNING id`, projectID, "app-"+uuid.NewString()[:8])
	f.insert(t, `INSERT INTO pki_application_profiles ("applicationId", "profileId", "scepConfigId") VALUES ($1, $2, $3) RETURNING id`,
		appID, profileID, f.config(t, withConfig, false))
	return appID
}

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	sceptest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), fixtures{db: db})
}

func (f fixtures) DynamicChallenge(t *testing.T, configID uuid.UUID, hashedChallenge string, expiresAt time.Time) {
	f.insert(t, `INSERT INTO pki_scep_dynamic_challenges ("scepConfigId", "hashedChallenge", "expiresAt") VALUES ($1, $2, $3) RETURNING id`,
		configID, hashedChallenge, expiresAt)
}

func (f fixtures) Transaction(t *testing.T, profileID uuid.UUID, transactionID string, expiresAt time.Time) {
	f.insert(t, `INSERT INTO pki_scep_transactions ("profileId", "transactionId", "senderNonce", "signerCertDer", "expiresAt")
		VALUES ($1, $2, $3, $4, $5) RETURNING id`, profileID, transactionID, []byte("nonce"), []byte("signer"), expiresAt)
}
