//go:build integration

package store_test

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/certificates/pkiinstallation/models"
	"github.com/infisical/api/internal/domain/certificates/pkiinstallation/store"
	pkiinstallationtest "github.com/infisical/api/internal/domain/certificates/pkiinstallation/testing"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type seeder struct{ db pg.DB }

func (s seeder) NewProject(t *testing.T) string { return pgtest.NewProject(t, s.db) }

func (s seeder) exec(t *testing.T, sql string, args pgx.NamedArgs) {
	t.Helper()
	if _, err := s.db.Primary().Exec(t.Context(), sql, args); err != nil {
		t.Fatal(err)
	}
}

func (s seeder) AddInstallation(t *testing.T, in models.Installation, credentials []byte) {
	t.Helper()
	details := in.LocationDetails
	if len(details) == 0 || string(details) == "null" {
		details = json.RawMessage(`{}`)
	}
	s.exec(t, `INSERT INTO pki_certificate_installations (id, "projectId", "locationType", "locationDetails", "locationFingerprint",
		name, type, "lastSeenAt", "createdAt", "updatedAt", "encryptedCredentials")
		VALUES (@id, @projectId, @locationType, @details, @fingerprint, @name, @type, @lastSeenAt, @lastSeenAt, @lastSeenAt, @credentials)`,
		pgx.NamedArgs{
			"id": in.ID, "projectId": in.ProjectID, "locationType": in.LocationType, "details": string(details),
			"fingerprint": in.LocationFingerprint, "name": in.Name, "type": in.Type, "lastSeenAt": in.LastSeenAt, "credentials": credentials,
		})
}

func (s seeder) AddCertificate(t *testing.T, project string, installationID uuid.UUID, c models.LinkedCertificate) {
	t.Helper()
	s.exec(t, `INSERT INTO certificates (id, status, "serialNumber", "friendlyName", "commonName", "notBefore", "notAfter", "projectId")
		VALUES (@id, @status, @serial, @friendlyName, @cn, @notBefore, @notAfter, @projectId)`, pgx.NamedArgs{
		"id": c.CertificateID, "status": *c.Status, "serial": *c.SerialNumber, "friendlyName": *c.FriendlyName, "cn": *c.CommonName,
		"notBefore": *c.NotBefore, "notAfter": *c.NotAfter, "projectId": project,
	})
	s.exec(t, `INSERT INTO pki_certificate_installation_certs ("installationId", "certificateId", "firstSeenAt", "lastSeenAt")
		VALUES (@installationId, @certificateId, @firstSeenAt, @lastSeenAt)`, pgx.NamedArgs{
		"installationId": installationID, "certificateId": c.CertificateID, "firstSeenAt": c.FirstSeenAt, "lastSeenAt": c.LastSeenAt,
	})
}

func (s seeder) AddDiscovery(t *testing.T, project string, installationID uuid.UUID, name string, lastScannedAt time.Time) uuid.UUID {
	t.Helper()
	id := uuid.New()
	s.exec(t, `INSERT INTO pki_discovery_configs (id, "projectId", name, "targetConfig") VALUES (@id, @projectId, @name, '{}')`,
		pgx.NamedArgs{"id": id, "projectId": project, "name": name})
	s.exec(t, `INSERT INTO pki_discovery_installations ("discoveryId", "installationId", "lastScannedAt")
		VALUES (@discoveryId, @installationId, @lastScannedAt)`,
		pgx.NamedArgs{"discoveryId": id, "installationId": installationID, "lastScannedAt": lastScannedAt})
	return id
}

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	pkiinstallationtest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), seeder{db})
}
