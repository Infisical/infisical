//go:build integration

package store_test

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/approvalconfig/models"
	"github.com/infisical/api/internal/domain/pam/approvalconfig/store"
	approvalconfigtest "github.com/infisical/api/internal/domain/pam/approvalconfig/testing"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	approvalconfigtest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), &pgFixtures{db: db})
}

type pgFixtures struct {
	db  pg.DB
	seq int
}

func (f *pgFixtures) scanID(t *testing.T, query string, args ...any) uuid.UUID {
	t.Helper()
	var id uuid.UUID
	if err := f.db.Primary().QueryRow(context.Background(), query, args...).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

func (f *pgFixtures) NewFolder(t *testing.T) uuid.UUID {
	projectID := pgtest.NewProject(t, f.db)
	return f.scanID(t, `INSERT INTO pam_folders ("projectId", name) VALUES ($1, $2) RETURNING id`, projectID, "folder-"+uuid.NewString())
}

func (f *pgFixtures) AddConfig(t *testing.T, folderID uuid.UUID, channels []models.NotificationChannel, events []models.NotificationEvent) uuid.UUID {
	t.Helper()
	integrationID := f.scanID(t, `
		INSERT INTO workflow_integrations (integration, slug, "orgId")
		SELECT 'slack', $2, p."orgId" FROM pam_folders pf JOIN projects p ON p.id = pf."projectId" WHERE pf.id = $1
		RETURNING id`, folderID, "slack-"+uuid.NewString())
	rawChannels, _ := json.Marshal(channels)
	rawEvents, _ := json.Marshal(events)
	f.seq++
	return f.scanID(t, `
		INSERT INTO pam_folder_notification_configs ("folderId", "workflowIntegrationId", channels, events, "createdAt")
		VALUES ($1, $2, $3, $4, $5) RETURNING id`, folderID, integrationID, rawChannels, rawEvents,
		time.Now().Add(time.Duration(f.seq)*time.Millisecond))
}
