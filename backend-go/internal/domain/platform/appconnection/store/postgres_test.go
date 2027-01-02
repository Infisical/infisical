//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnection/store"
	appconnectiontest "github.com/infisical/api/internal/domain/platform/appconnection/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	appconnectiontest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), appconnectiontest.Fixtures{
		NewOrg: func(t *testing.T) uuid.UUID { return uuid.MustParse(pgtest.NewOrg(t, db)) },
		NewProject: func(t *testing.T, orgID uuid.UUID) string {
			t.Helper()
			var id string
			slug := "project-" + uuid.NewString()
			if err := db.Primary().QueryRow(t.Context(),
				`INSERT INTO projects (name, slug, "orgId", type) VALUES ($1, $1, $2, 'secret-manager') RETURNING id`,
				slug, orgID).Scan(&id); err != nil {
				t.Fatal(err)
			}
			return id
		},
		NewGitHubApp: func(t *testing.T, orgID uuid.UUID) uuid.UUID {
			t.Helper()
			var id uuid.UUID
			if err := db.Primary().QueryRow(t.Context(), `
				INSERT INTO github_apps ("orgId", name, "appId", "clientId", "encryptedClientSecret", "encryptedPrivateKey", slug)
				VALUES ($1, $2, '1', 'client', 'x', 'x', $2) RETURNING id`, orgID, "app-"+uuid.NewString()).Scan(&id); err != nil {
				t.Fatal(err)
			}
			return id
		},
	})
}

func TestPostgresUsageStore_EmptyDatabase(t *testing.T) {
	db := pgtest.New(t)
	usage := store.NewUsagePostgres(pgtx.PoolConn(db))
	id := uuid.New()
	if names, err := usage.FindDevicePostureTemplateNames(t.Context(), id); err != nil || len(names) != 0 {
		t.Fatalf("FindDevicePostureTemplateNames: %v %v", names, err)
	}
	if used, err := usage.HasExternalCAValidatingThrough(t.Context(), id); err != nil || used {
		t.Fatalf("HasExternalCAValidatingThrough: %v %v", used, err)
	}
	if ids, err := usage.FindPendingCertificateRequestIDsValidatingThrough(t.Context(), id, 4); err != nil || len(ids) != 0 {
		t.Fatalf("FindPendingCertificateRequestIDsValidatingThrough: %v %v", ids, err)
	}
	if count, err := usage.CountUnrevokedHoneyTokens(t.Context(), id); err != nil || count != 0 {
		t.Fatalf("CountUnrevokedHoneyTokens: %d %v", count, err)
	}
}
