//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	accountstore "github.com/infisical/api/internal/domain/pam/account/store"
	accounttest "github.com/infisical/api/internal/domain/pam/account/testing"
	templatestore "github.com/infisical/api/internal/domain/pam/accounttemplate/store"
	accounttemplatetest "github.com/infisical/api/internal/domain/pam/accounttemplate/testing"
	"github.com/infisical/api/internal/domain/pam/accounttype"
	"github.com/infisical/api/internal/domain/pam/deviceposture/store"
	deviceposturetest "github.com/infisical/api/internal/domain/pam/deviceposture/testing"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func newOwner(t *testing.T, db pg.DB) deviceposturetest.Owner {
	t.Helper()
	ctx := t.Context()
	var projectID string
	if err := db.Primary().QueryRow(ctx, `INSERT INTO projects (name, slug, "orgId", type) VALUES ($1, $1, $2, 'pam') RETURNING id`,
		"pam-"+uuid.NewString()[:8], pgtest.NewOrg(t, db)).Scan(&projectID); err != nil {
		t.Fatalf("project: %v", err)
	}
	tpl, err := templatestore.NewPostgres(pgtx.PoolConn(db)).Create(ctx,
		accounttemplatetest.NewTemplate(t, projectID, "tpl-"+uuid.NewString()[:8], accounttype.SSH))
	if err != nil {
		t.Fatalf("template: %v", err)
	}
	account, err := accountstore.NewPostgres(pgtx.PoolConn(db)).Create(ctx, accounttest.NewAccount(t,
		accounttest.TemplateRef{ProjectID: projectID, ID: tpl.ID(), Type: accounttype.SSH}, "acct"))
	if err != nil {
		t.Fatalf("account: %v", err)
	}
	var userID uuid.UUID
	if err := db.Primary().QueryRow(ctx, `INSERT INTO users (username) VALUES ($1) RETURNING id`,
		"user-"+uuid.NewString()).Scan(&userID); err != nil {
		t.Fatalf("user: %v", err)
	}
	return deviceposturetest.Owner{ProjectID: projectID, AccountID: account.ID(), UserID: userID}
}

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	deviceposturetest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), func(t *testing.T) deviceposturetest.Owner {
		return newOwner(t, db)
	})
}
