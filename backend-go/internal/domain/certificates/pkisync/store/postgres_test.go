//go:build integration

package store_test

import (
	"encoding/json"
	"testing"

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
		"connectionId", "createdAt", "updatedAt", filters)
		VALUES (@id, @name, @destination, @auto, @config, @options, @projectId, @connectionId, @createdAt, @createdAt, @filters)`, pgx.NamedArgs{
		"id": sy.ID, "name": sy.Name, "destination": string(sy.Destination), "auto": sy.IsAutoSyncEnabled,
		"config": encode(t, sy.DestinationConfig), "options": encode(t, sy.SyncOptions), "projectId": sy.ProjectID,
		"connectionId": sy.ConnectionID, "createdAt": sy.CreatedAt, "filters": filters,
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

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	pkisynctest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), seeder{db})
}
