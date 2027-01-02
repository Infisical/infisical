//go:build integration

package store_test

import (
	"fmt"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/pamsession/store"
	pamsessiontest "github.com/infisical/api/internal/domain/pam/pamsession/testing"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func insertID(t *testing.T, db pg.DB, sql string, args ...any) uuid.UUID {
	t.Helper()
	var id uuid.UUID
	if err := db.Primary().QueryRow(t.Context(), sql, args...).Scan(&id); err != nil {
		t.Fatalf("fixture %q: %v", sql, err)
	}
	return id
}

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	conn := pgtx.PoolConn(db)
	pamsessiontest.RunStoreContract(t, store.NewPostgres(conn), store.NewChunkPostgres(conn), pamsessiontest.Fixtures{
		NewProject: func(t *testing.T) (string, uuid.UUID) {
			org := uuid.MustParse(pgtest.NewOrg(t, db))
			slug := "pam-" + uuid.NewString()
			project := insertID(t, db, `INSERT INTO projects (name, slug, "orgId", type) VALUES ($1, $1, $2, 'pam') RETURNING id::uuid`, slug, org)
			return project.String(), org
		},
		NewAccount: func(t *testing.T, projectID string) (uuid.UUID, uuid.UUID) {
			folder := insertID(t, db, `INSERT INTO pam_folders ("projectId", name) VALUES ($1, $2) RETURNING id`, projectID, "folder-"+uuid.NewString())
			template := insertID(t, db, `INSERT INTO pam_account_templates ("projectId", name, type) VALUES ($1, $2, 'postgres') RETURNING id`, projectID, "tpl-"+uuid.NewString())
			account := insertID(t, db, `INSERT INTO pam_accounts ("projectId", "folderId", name, "encryptedCredentials", "templateId", "encryptedConnectionDetails")
				VALUES ($1, $2, $3, '\x00', $4, '\x00') RETURNING id`, projectID, folder, "account-"+uuid.NewString(), template)
			return account, folder
		},
		NewGateway: func(t *testing.T, orgID uuid.UUID) (uuid.UUID, string) {
			name := fmt.Sprintf("gw-%s", uuid.NewString()[:8])
			return insertID(t, db, `INSERT INTO gateways_v2 ("orgId", name) VALUES ($1, $2) RETURNING id`, orgID, name), name
		},
		NewUser: func(t *testing.T) uuid.UUID {
			return insertID(t, db, `INSERT INTO users (username) VALUES ($1) RETURNING id`, "user-"+uuid.NewString())
		},
	})
}
