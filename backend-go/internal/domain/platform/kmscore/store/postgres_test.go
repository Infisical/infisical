//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/kmscore/store"
	kmscoretest "github.com/infisical/api/internal/domain/platform/kmscore/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStores_Contract(t *testing.T) {
	db := pgtest.New(t)
	conn := pgtx.PoolConn(db)
	exec := func(t *testing.T, sql string, args ...any) {
		t.Helper()
		if _, err := db.Primary().Exec(t.Context(), sql, args...); err != nil {
			t.Fatalf("%s: %v", sql, err)
		}
	}
	for _, table := range []string{"kms_root_config", "kms_kek_history", "kms_legacy_encryption_keys"} {
		exec(t, `DELETE FROM `+table)
	}

	kmscoretest.RunStoreContract(t, kmscoretest.Stores{
		Keys: store.NewPostgresKeys(conn), KeyVersions: store.NewPostgresKeyVersions(conn),
		OrganizationKeys: store.NewPostgresOrganizationKeys(conn), ProjectKeys: store.NewPostgresProjectKeys(conn),
		RootKeyConfigs: store.NewPostgresRootKeyConfigs(conn), KekHistory: store.NewPostgresKekHistory(conn),
		LegacyKeys: store.NewPostgresLegacyKeys(conn),
	}, kmscoretest.Fixtures{
		NewOrg: func(t *testing.T, parent *uuid.UUID) uuid.UUID {
			id := uuid.MustParse(pgtest.NewOrg(t, db))
			if parent != nil {
				exec(t, `UPDATE organizations SET "rootOrgId" = $1, "parentOrgId" = $1 WHERE id = $2`, *parent, id)
			}
			return id
		},
		NewProject: func(t *testing.T, orgID uuid.UUID) string {
			t.Helper()
			var id string
			slug := "kms-" + uuid.NewString()
			if err := db.Primary().QueryRow(t.Context(),
				`INSERT INTO projects (name, slug, "orgId", type) VALUES ($1, $1, $2, 'secret-manager') RETURNING id`, slug, orgID).Scan(&id); err != nil {
				t.Fatalf("insert project: %v", err)
			}
			return id
		},
		MarkProjectPendingDeletion: func(t *testing.T, projectID string) {
			exec(t, `UPDATE projects SET "deleteAfter" = now() + interval '1 day' WHERE id = $1`, projectID)
		},
	})
}
