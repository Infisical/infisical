//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certmanagerinstance/models"
	"github.com/infisical/api/internal/domain/certificates/certmanagerinstance/store"
	certmanagerinstancetest "github.com/infisical/api/internal/domain/certificates/certmanagerinstance/testing"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func insertProject(t *testing.T, db pg.DB, orgID, projectType string) models.Project {
	t.Helper()
	var p models.Project
	slug := "p-" + uuid.NewString()[:8]
	if err := db.Primary().QueryRow(t.Context(),
		`INSERT INTO projects (name, slug, "orgId", type) VALUES ($1, $1, $2, $3) RETURNING id, name, slug, "createdAt"`,
		slug, orgID, projectType).Scan(&p.ID, &p.Name, &p.Slug, &p.CreatedAt); err != nil {
		t.Fatalf("insert project: %v", err)
	}
	return p
}

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	certmanagerinstancetest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), func(t *testing.T) certmanagerinstancetest.Fixture {
		t.Helper()
		org := pgtest.NewOrg(t, db)
		fx := certmanagerinstancetest.Fixture{
			OrgID:             uuid.MustParse(org),
			CertManager:       []models.Project{insertProject(t, db, org, "cert-manager"), insertProject(t, db, org, "cert-manager")},
			OtherTypeProject:  insertProject(t, db, org, "secret-manager").ID,
			OtherOrgProjectID: insertProject(t, db, pgtest.NewOrg(t, db), "cert-manager").ID,
		}
		return fx
	})
}
