//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/account/store"
	accounttest "github.com/infisical/api/internal/domain/pam/account/testing"
	templatestore "github.com/infisical/api/internal/domain/pam/accounttemplate/store"
	accounttemplatetest "github.com/infisical/api/internal/domain/pam/accounttemplate/testing"
	"github.com/infisical/api/internal/domain/pam/accounttype"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func newTemplate(t *testing.T, db pg.DB, typ accounttype.Type) accounttest.TemplateRef {
	t.Helper()
	var projectID string
	if err := db.Primary().QueryRow(t.Context(),
		`INSERT INTO projects (name, slug, "orgId", type) VALUES ($1, $1, $2, 'pam') RETURNING id`,
		"pam-"+uuid.NewString()[:8], pgtest.NewOrg(t, db)).Scan(&projectID); err != nil {
		t.Fatalf("project: %v", err)
	}
	name := "tpl-" + uuid.NewString()[:8]
	tpl, err := templatestore.NewPostgres(pgtx.PoolConn(db)).Create(t.Context(), accounttemplatetest.NewTemplate(t, projectID, name, typ))
	if err != nil {
		t.Fatalf("template: %v", err)
	}
	return accounttest.TemplateRef{ProjectID: projectID, ID: tpl.ID(), Type: typ, Name: name}
}

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	accounttest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), func(t *testing.T, typ accounttype.Type) accounttest.TemplateRef {
		return newTemplate(t, db, typ)
	})
}
