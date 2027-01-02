//go:build integration

package store_test

import (
	"encoding/json"
	"fmt"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/certificates/pkisync/models"
	"github.com/infisical/api/internal/domain/certificates/pkisync/store"
	pkisynctest "github.com/infisical/api/internal/domain/certificates/pkisync/testing"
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

func encode(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func (s seeder) AddSync(t *testing.T, sy models.Sync) models.Sync {
	t.Helper()
	s.exec(t, `INSERT INTO app_connections (id, name, app, method, "encryptedCredentials", "orgId", "projectId")
		SELECT @id, @name, @app, 'client-secret', '\x00'::bytea, "orgId", id FROM projects WHERE id = @projectId`, pgx.NamedArgs{
		"id": sy.ConnectionID, "name": sy.ConnectionName, "app": sy.ConnectionApp, "projectId": sy.ProjectID,
	})
	var filters any
	if sy.Filters != nil {
		stored := map[string]any{}
		if sy.Filters.ProfileIDs != nil {
			stored["profileIds"] = sy.Filters.ProfileIDs
		}
		if sy.Filters.CertificateOrderIDs != nil {
			stored["certificateOrderIds"] = sy.Filters.CertificateOrderIDs
		}
		if sy.Filters.Metadata != nil {
			list := []map[string]any{}
			for _, m := range sy.Filters.Metadata {
				list = append(list, map[string]any{"key": m.Key, "value": m.Value})
			}
			stored["metadata"] = list
		}
		filters = encode(t, stored)
	}
	s.exec(t, `INSERT INTO pki_syncs (id, name, destination, "isAutoSyncEnabled", "destinationConfig", "syncOptions", "projectId",
		"connectionId", "createdAt", "updatedAt", filters, "syncStatus", "lastSyncMessage")
		VALUES (@id, @name, @destination, @auto, @config, @options, @projectId, @connectionId, @createdAt, @createdAt, @filters,
		@syncStatus, @lastSyncMessage)`, pgx.NamedArgs{
		"id": sy.ID, "name": sy.Name, "destination": string(sy.Destination), "auto": sy.IsAutoSyncEnabled,
		"config": encode(t, sy.DestinationConfig), "options": encode(t, sy.SyncOptions), "projectId": sy.ProjectID,
		"connectionId": sy.ConnectionID, "createdAt": sy.CreatedAt, "filters": filters,
		"syncStatus": sy.LastSync.Status, "lastSyncMessage": sy.LastSync.Message,
	})
	return sy
}

func (s seeder) AddCertificate(t *testing.T, project string, c pkisynctest.LinkedCertificate) {
	t.Helper()
	s.exec(t, `INSERT INTO certificates (id, status, "serialNumber", "friendlyName", "commonName", "notBefore", "notAfter", "projectId", "orderId")
		VALUES (@id, @status, @serial, @cn, @cn, @notBefore, @notAfter, @projectId, @orderId)`, pgx.NamedArgs{
		"id": c.CertificateID, "status": *c.CertificateStatus, "serial": *c.SerialNumber, "cn": *c.CommonName,
		"notBefore": *c.NotBefore, "notAfter": *c.NotAfter, "projectId": project, "orderId": *c.OrderID,
	})
	if c.Deleted {
		s.exec(t, `UPDATE certificates SET "deletedAt" = NOW() WHERE id = @id`, pgx.NamedArgs{"id": c.CertificateID})
	}
	var metadata any
	if c.Metadata != nil {
		metadata = encode(t, c.Metadata)
	}
	s.exec(t, `INSERT INTO certificate_syncs (id, "pkiSyncId", "certificateId", "syncStatus", "createdAt", "updatedAt", "syncMetadata")
		VALUES (@id, @syncId, @certificateId, NULL, @createdAt, @createdAt, @metadata)`, pgx.NamedArgs{
		"id": c.ID, "syncId": c.SyncID, "certificateId": c.CertificateID, "createdAt": c.CreatedAt, "metadata": metadata,
	})
}

func (s seeder) AddApplication(t *testing.T, project, name string, profiles int) pkisynctest.ApplicationFixture {
	t.Helper()
	app := pkisynctest.ApplicationFixture{Application: models.Application{ID: uuid.New(), ProjectID: project, Name: name}}
	s.exec(t, `INSERT INTO pki_applications (id, "projectId", name) VALUES (@id, @projectId, @name)`,
		pgx.NamedArgs{"id": app.ID, "projectId": project, "name": name})
	for n := range profiles {
		id, slug := uuid.New(), fmt.Sprintf("%s-profile-%d", name, n+1)
		tx, err := s.db.Primary().Begin(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		// The profile's certificate policy is outside what the sync store reads, so its foreign key is skipped.
		for _, stmt := range []string{
			`SET LOCAL session_replication_role = replica`,
			`INSERT INTO pki_certificate_profiles (id, "projectId", "certificatePolicyId", slug, "enrollmentType")
				VALUES (@id, @projectId, gen_random_uuid(), @slug, 'api')`,
			`INSERT INTO pki_application_profiles ("applicationId", "profileId") VALUES (@appId, @id)`,
		} {
			if _, err := tx.Exec(t.Context(), stmt, pgx.NamedArgs{"id": id, "projectId": project, "slug": slug, "appId": app.ID}); err != nil {
				_ = tx.Rollback(t.Context())
				t.Fatal(err)
			}
		}
		if err := tx.Commit(t.Context()); err != nil {
			t.Fatal(err)
		}
		app.ProfileIDs = append(app.ProfileIDs, id)
		app.ProfileSlugs = append(app.ProfileSlugs, slug)
	}
	return app
}

func (s seeder) AddStandaloneCertificate(t *testing.T, c pkisynctest.CertificateFixture) {
	t.Helper()
	friendly := c.CommonName
	if c.FriendlyName != nil {
		friendly = *c.FriendlyName
	}
	s.exec(t, `INSERT INTO certificates (id, status, "serialNumber", "friendlyName", "commonName", "altNames", "notBefore", "notAfter",
		"projectId", "applicationId", "orderId", "profileId", "renewedByCertificateId", "deletedAt", "createdAt")
		VALUES (@id, @status, @serial, @friendly, @cn, @altNames, @notBefore, @notAfter, @projectId, @appId, @orderId, @profileId,
		@renewedBy, @deletedAt, @createdAt)`, pgx.NamedArgs{
		"id": c.ID, "status": string(c.Status), "serial": c.SerialNumber, "friendly": friendly, "cn": c.CommonName,
		"altNames": c.AltNames, "notBefore": c.NotBefore, "notAfter": c.NotAfter, "projectId": c.ProjectID,
		"appId": c.ApplicationID, "orderId": c.OrderID, "profileId": c.ProfileID, "renewedBy": c.RenewedByCertificateID,
		"deletedAt": c.DeletedAt, "createdAt": c.CreatedAt,
	})
	for _, m := range c.Metadata {
		s.exec(t, `INSERT INTO resource_metadata (key, value, "orgId", "certificateId")
			SELECT @key, @value, "orgId", @certificateId FROM projects WHERE id = @projectId`,
			pgx.NamedArgs{"key": m.Key, "value": m.Value, "certificateId": c.ID, "projectId": c.ProjectID})
	}
}

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	pkisynctest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), seeder{db})
}
