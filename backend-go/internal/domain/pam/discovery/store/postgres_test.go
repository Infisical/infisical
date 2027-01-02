//go:build integration

package store_test

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/discovery/models"
	"github.com/infisical/api/internal/domain/pam/discovery/store"
	discoverytest "github.com/infisical/api/internal/domain/pam/discovery/testing"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	discoverytest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), &pgFixtures{db: db})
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

// at spaces rows apart so ordering by createdAt does not depend on statement timing.
func (f *pgFixtures) at() time.Time {
	f.seq++
	return time.Now().Add(time.Duration(f.seq) * time.Millisecond)
}

func (f *pgFixtures) NewProject(t *testing.T) string { return pgtest.NewProject(t, f.db) }

func (f *pgFixtures) account(t *testing.T, projectID, name string, folderID *uuid.UUID) uuid.UUID {
	t.Helper()
	templateID := f.scanID(t, `INSERT INTO pam_account_templates ("projectId", name, type) VALUES ($1, $2, 'windows-ad') RETURNING id`,
		projectID, "tpl-"+uuid.NewString())
	return f.scanID(t, `
		INSERT INTO pam_accounts ("projectId", "folderId", name, "encryptedCredentials", "templateId", "encryptedConnectionDetails")
		VALUES ($1, $2, $3, '\x00', $4, '\x00') RETURNING id`, projectID, folderID, name, templateID)
}

func (f *pgFixtures) AddSource(t *testing.T, projectID, name string, discoveryType models.Type) *models.Source {
	t.Helper()
	credentialID := f.account(t, projectID, "cred-"+uuid.NewString(), nil)
	id := f.scanID(t, `
		INSERT INTO pam_discovery_sources ("projectId", name, "discoveryType", "credentialAccountId", "discoveryConfiguration")
		VALUES ($1, $2, $3, $4, '{}') RETURNING id`, projectID, name, string(discoveryType), credentialID)
	src, err := store.NewPostgres(pgtx.PoolConn(f.db)).FindSource(context.Background(), id)
	if err != nil {
		t.Fatal(err)
	}
	return src
}

func (f *pgFixtures) AddRun(t *testing.T, sourceID uuid.UUID, status models.RunStatus, errorMessage *string) models.Run {
	t.Helper()
	at := f.at()
	id := f.scanID(t, `
		INSERT INTO pam_discovery_source_runs ("discoverySourceId", status, "triggeredBy", "errorMessage", "createdAt", "updatedAt")
		VALUES ($1, $2, 'manual', $3, $4, $4) RETURNING id`, sourceID, string(status), errorMessage, at)
	return models.Run{ID: id, DiscoverySourceID: sourceID, Status: status, ErrorMessage: errorMessage, CreatedAt: at}
}

func (f *pgFixtures) AddStaged(t *testing.T, sourceID uuid.UUID, name string) uuid.UUID {
	t.Helper()
	return f.scanID(t, `
		INSERT INTO pam_discovered_accounts ("discoverySourceId", "accountType", name, fingerprint, "encryptedDetails", "createdAt")
		VALUES ($1, 'windows-ad', $2, $3, '\x00', $4) RETURNING id`, sourceID, name, "fp-"+uuid.NewString(), f.at())
}

func (f *pgFixtures) AddStale(t *testing.T, sourceID uuid.UUID, accountName string, folderName *string) uuid.UUID {
	t.Helper()
	var projectID string
	if err := f.db.Primary().QueryRow(context.Background(), `SELECT "projectId" FROM pam_discovery_sources WHERE id = $1`, sourceID).Scan(&projectID); err != nil {
		t.Fatal(err)
	}
	var folderID *uuid.UUID
	if folderName != nil {
		id := f.scanID(t, `INSERT INTO pam_folders ("projectId", name) VALUES ($1, $2) RETURNING id`, projectID, *folderName)
		folderID = &id
	}
	accountID := f.account(t, projectID, accountName, folderID)
	return f.scanID(t, `
		INSERT INTO pam_discovered_accounts ("discoverySourceId", "accountType", name, fingerprint, "encryptedDetails",
			"importedAccountId", "isStale", "lastDiscoveredAt")
		VALUES ($1, 'windows-ad', $2, $3, '\x00', $4, true, $5) RETURNING id`,
		sourceID, "discovered-"+accountName, "fp-"+uuid.NewString(), accountID, f.at())
}

func (f *pgFixtures) AddDependency(t *testing.T, discoveredAccountID uuid.UUID, name string) models.Dependency {
	t.Helper()
	id := f.scanID(t, `
		INSERT INTO pam_account_dependencies ("projectId", fingerprint, "discoveredAccountId", type, name, machine, data)
		SELECT s."projectId", $2, $1, 'windows-service', $3, 'host-1', '{}'
		FROM pam_discovered_accounts d JOIN pam_discovery_sources s ON s.id = d."discoverySourceId"
		WHERE d.id = $1 RETURNING id`, discoveredAccountID, "dep-"+uuid.NewString(), name)
	return models.Dependency{ID: id, DiscoveredAccountID: discoveredAccountID, Type: "windows-service", Name: name, Machine: "host-1"}
}
