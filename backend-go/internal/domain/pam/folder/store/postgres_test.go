//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/folder/store"
	pamfoldertest "github.com/infisical/api/internal/domain/pam/folder/testing"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type fixtures struct{ db pg.DB }

func (f fixtures) exec(t *testing.T, sql string, args ...any) {
	t.Helper()
	if _, err := f.db.Primary().Exec(t.Context(), sql, args...); err != nil {
		t.Fatalf("%s: %v", sql, err)
	}
}

func (f fixtures) NewPamProject(t *testing.T) (uuid.UUID, string) {
	orgID := uuid.MustParse(pgtest.NewOrg(t, f.db))
	var id string
	if err := f.db.Primary().QueryRow(t.Context(), `INSERT INTO projects (name, slug, "orgId", type) VALUES ($1, $1, $2, 'pam') RETURNING id`,
		"pam-"+uuid.NewString()[:8], orgID).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return orgID, id
}

func (f fixtures) NewUser(t *testing.T) uuid.UUID {
	id := uuid.New()
	f.exec(t, `INSERT INTO users (id, email, username) VALUES ($1, $2, $2)`, id, id.String()+"@test.local")
	return id
}

// AddAccount seeds an account of an AWS IAM template (reachable without a gateway); an inaccessible one has no
// credential configured.
func (f fixtures) AddAccount(t *testing.T, projectID string, folderID uuid.UUID, accessible bool) string {
	var templateID, accountID string
	if err := f.db.Primary().QueryRow(t.Context(), `INSERT INTO pam_account_templates ("projectId", name, type) VALUES ($1, $2, 'aws-iam') RETURNING id`,
		projectID, "t-"+uuid.NewString()[:8]).Scan(&templateID); err != nil {
		t.Fatal(err)
	}
	if err := f.db.Primary().QueryRow(t.Context(), `INSERT INTO pam_accounts ("projectId", "folderId", "templateId", name,
		"encryptedCredentials", "encryptedConnectionDetails", "credentialConfigured") VALUES ($1, $2, $3, $4, '\x00', '\x00', $5) RETURNING id`,
		projectID, folderID, templateID, "a-"+uuid.NewString()[:8], accessible).Scan(&accountID); err != nil {
		t.Fatal(err)
	}
	return accountID
}

func (f fixtures) AddGroupAdmin(t *testing.T, orgID uuid.UUID, projectID string, folderID, userID uuid.UUID) {
	groupID, membershipID := uuid.New(), uuid.New()
	f.exec(t, `INSERT INTO groups (id, "orgId", name, slug) VALUES ($1, $2, $3, $3)`, groupID, orgID, groupID.String())
	f.exec(t, `INSERT INTO user_group_membership ("userId", "groupId") VALUES ($1, $2)`, userID, groupID)
	f.exec(t, `INSERT INTO memberships (id, scope, "scopeOrgId", "scopeProjectId", "scopeResourceType", "scopeResourceId", "actorGroupId", "isActive")
		VALUES ($1, 'resource', $2, $3, 'pam-folder', $4, $5, true)`, membershipID, orgID, projectID, folderID.String(), groupID)
	f.exec(t, `INSERT INTO membership_roles ("membershipId", role) VALUES ($1, 'admin')`, membershipID)
}

func TestPostgresStoreContract(t *testing.T) {
	db := pgtest.New(t)
	pamfoldertest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), fixtures{db: db})
}
