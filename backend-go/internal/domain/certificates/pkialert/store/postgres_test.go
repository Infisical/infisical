//go:build integration

package store_test

import (
	"encoding/json"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/certificates/pkialert/models"
	"github.com/infisical/api/internal/domain/certificates/pkialert/store"
	pkialerttest "github.com/infisical/api/internal/domain/certificates/pkialert/testing"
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

func (s seeder) AddAlert(t *testing.T, rec models.Record) {
	t.Helper()
	filters := make([]map[string]any, 0, len(rec.Filters))
	for _, f := range rec.Filters {
		var value any
		switch {
		case f.Value.Str != nil:
			value = *f.Value.Str
		case f.Value.List != nil:
			value = f.Value.List
		case f.Value.Bool != nil:
			value = *f.Value.Bool
		}
		filters = append(filters, map[string]any{"field": f.Field, "operator": f.Operator, "value": value})
	}
	encoded, err := json.Marshal(filters)
	if err != nil {
		t.Fatal(err)
	}
	s.exec(t, `INSERT INTO pki_alerts_v2 (id, name, "eventType", "alertBefore", filters, enabled, "projectId", "createdAt", "updatedAt")
		VALUES (@id, @name, @eventType, @alertBefore, @filters, @enabled, @projectId, @createdAt, @createdAt)`, pgx.NamedArgs{
		"id": rec.ID, "name": rec.Name, "eventType": string(rec.EventType), "alertBefore": rec.AlertBefore,
		"filters": string(encoded), "enabled": rec.Enabled, "projectId": rec.ProjectID, "createdAt": rec.CreatedAt,
	})
	for _, ch := range rec.Channels {
		s.exec(t, `INSERT INTO pki_alert_channels (id, "alertId", "channelType", config, enabled)
			VALUES (@id, @alertId, @type, @config, @enabled)`, pgx.NamedArgs{
			"id": ch.ID, "alertId": rec.ID, "type": string(ch.Type), "config": string(ch.PlainConfig), "enabled": ch.Enabled,
		})
	}
}

func (s seeder) AddCertificate(t *testing.T, c pkialerttest.Certificate) {
	t.Helper()
	s.exec(t, `INSERT INTO certificates (id, status, "serialNumber", "friendlyName", "commonName", "notBefore", "notAfter", "projectId", "applicationId")
		VALUES (@id, @status, @serial, @cn, @cn, @notBefore, @notAfter, @projectId, @applicationId)`, pgx.NamedArgs{
		"id": c.ID, "status": c.Status, "serial": c.SerialNumber, "cn": c.CommonName, "notBefore": c.NotBefore,
		"notAfter": c.NotAfter, "projectId": c.ProjectID, "applicationId": c.ApplicationID,
	})
	if c.Renewed {
		s.exec(t, `UPDATE certificates SET "renewedByCertificateId" = id WHERE id = @id`, pgx.NamedArgs{"id": c.ID})
	}
	if c.Deleted {
		s.exec(t, `UPDATE certificates SET "deletedAt" = NOW() WHERE id = @id`, pgx.NamedArgs{"id": c.ID})
	}
}

func (s seeder) MarkAlerted(t *testing.T, alertID, certificateID uuid.UUID) {
	t.Helper()
	historyID := uuid.New()
	s.exec(t, `INSERT INTO pki_alert_history (id, "alertId", "hasNotificationSent") VALUES (@id, @alertId, true)`,
		pgx.NamedArgs{"id": historyID, "alertId": alertID})
	s.exec(t, `INSERT INTO pki_alert_history_certificate ("alertHistoryId", "certificateId") VALUES (@h, @c)`,
		pgx.NamedArgs{"h": historyID, "c": certificateID})
}

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	pkialerttest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), seeder{db})
}
