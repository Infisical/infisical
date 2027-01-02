//go:build integration

package store_test

import (
	"encoding/json"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/externalca/models"
	"github.com/infisical/api/internal/domain/certificates/externalca/store"
	externalcatest "github.com/infisical/api/internal/domain/certificates/externalca/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	externalcatest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), externalcatest.Fixtures{
		NewProject: func(t *testing.T) string { return pgtest.NewProject(t, db) },
		SeedAlert: func(t *testing.T, projectID string, caIDs ...string) uuid.UUID {
			t.Helper()
			condition, err := json.Marshal(map[string]any{"caIds": caIDs})
			if err != nil {
				t.Fatal(err)
			}
			var alertID, channelID uuid.UUID
			err = db.Primary().QueryRow(t.Context(), `
				INSERT INTO alerts (name, "resourceType", "eventType", "triggerType", condition, "orgId", "projectId", "createdByActorType")
				SELECT 'ca-alert', $1, 'expiration', 'scheduled', $2, "orgId", id, 'user' FROM projects WHERE id = $3
				RETURNING id`, models.CAAlertResourceType, condition, projectID).Scan(&alertID)
			if err != nil {
				t.Fatal(err)
			}
			err = db.Primary().QueryRow(t.Context(), `
				INSERT INTO alert_channels (name, "channelType", "encryptedConfig", "orgId", "projectId", "createdByActorType")
				SELECT 'Email', 'email', '\x00'::bytea, "orgId", id, 'user' FROM projects WHERE id = $1
				RETURNING id`, projectID).Scan(&channelID)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := db.Primary().Exec(t.Context(), `INSERT INTO alert_channel_memberships ("alertId", "channelId") VALUES ($1, $2)`, alertID, channelID); err != nil {
				t.Fatal(err)
			}
			return alertID
		},
		AlertExists: func(t *testing.T, id uuid.UUID) bool {
			t.Helper()
			var alerts, orphanChannels int
			if err := db.Primary().QueryRow(t.Context(), `SELECT count(*) FROM alerts WHERE id = $1`, id).Scan(&alerts); err != nil {
				t.Fatal(err)
			}
			if err := db.Primary().QueryRow(t.Context(), `
				SELECT count(*) FROM alert_channels c WHERE NOT EXISTS (SELECT 1 FROM alert_channel_memberships m WHERE m."channelId" = c.id)`).Scan(&orphanChannels); err != nil {
				t.Fatal(err)
			}
			if orphanChannels != 0 {
				t.Fatal("a deleted alert left its channel behind")
			}
			return alerts == 1
		},
	})
}
