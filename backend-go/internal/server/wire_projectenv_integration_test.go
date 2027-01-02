//go:build integration

package server

import (
	"testing"

	"github.com/google/uuid"

	envstore "github.com/infisical/api/internal/domain/platform/projectenv/store"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestEnvOtherDomainRows(t *testing.T) {
	ctx := t.Context()
	db := pgtest.New(t)
	conn := pgtx.PoolConn(db)
	rows := envOtherDomainRows{conn: conn}
	environments := envstore.NewPostgres(conn)
	projectID := pgtest.NewProject(t, db)
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := db.Primary().Exec(ctx, sql, args...); err != nil {
			t.Fatalf("%s: %v", sql, err)
		}
	}
	newEnv := func(slug string, position int) uuid.UUID {
		t.Helper()
		env, err := environments.Insert(ctx, envstore.NewEnvironment{ProjectID: projectID, Name: slug, Slug: slug, Position: position})
		if err != nil {
			t.Fatal(err)
		}
		if err := rows.CreateRoot(ctx, env.ID()); err != nil {
			t.Fatal(err)
		}
		return env.ID()
	}
	rootFolder := func(envID uuid.UUID) uuid.UUID {
		t.Helper()
		var id uuid.UUID
		err := db.Primary().QueryRow(ctx, `SELECT id FROM secret_folders WHERE "envId" = $1 AND name = 'root' AND "parentId" IS NULL AND version = 1`, envID).Scan(&id)
		if err != nil {
			t.Fatalf("root folder: %v", err)
		}
		return id
	}
	dev, prod := newEnv("dev", 1), newEnv("prod", 2)

	t.Run("finds the approval policy covering an environment", func(t *testing.T) {
		if _, found, err := rows.PolicyTypeInEnvironment(ctx, dev); found || err != nil {
			t.Fatalf("no policy yet: %v %v", found, err)
		}
		var orgID, policyID uuid.UUID
		if err := db.Primary().QueryRow(ctx, `SELECT "orgId" FROM projects WHERE id = $1`, projectID).Scan(&orgID); err != nil {
			t.Fatal(err)
		}
		err := db.Primary().QueryRow(ctx, `
			INSERT INTO approval_policies ("projectId", "organizationId", type, name, conditions, constraints)
			VALUES ($1, $2, 'secret-access', 'policy', '{}', '{}') RETURNING id`, projectID, orgID).Scan(&policyID)
		if err != nil {
			t.Fatal(err)
		}
		exec(`INSERT INTO approval_policy_secret_environments ("policyId", "envId", "secretPath") VALUES ($1, $2, '/')`, policyID, dev)

		policyType, found, err := rows.PolicyTypeInEnvironment(ctx, dev)
		if err != nil || !found || policyType != "secret-access" {
			t.Fatalf("got %q %v %v", policyType, found, err)
		}
	})

	t.Run("counts webhooks, leaving out deleted environments for the project", func(t *testing.T) {
		exec(`INSERT INTO webhooks ("envId", "encryptedUrl") VALUES ($1, '\x00'), ($1, '\x00'), ($2, '\x00')`, dev, prod)
		exec(`UPDATE project_environments SET "deleteAfter" = now() + interval '1 day' WHERE id = $1`, dev)
		t.Cleanup(func() { exec(`UPDATE project_environments SET "deleteAfter" = NULL WHERE id = $1`, dev) })

		inEnv, err := rows.WebhooksInEnvironment(ctx, dev)
		if err != nil || inEnv != 2 {
			t.Fatalf("WebhooksInEnvironment = %d %v", inEnv, err)
		}
		inProject, err := rows.WebhooksInProject(ctx, projectID)
		if err != nil || inProject != 1 {
			t.Fatalf("WebhooksInProject = %d %v", inProject, err)
		}
		if n, err := rows.RotationsInEnvironment(ctx, dev); n != 0 || err != nil {
			t.Fatalf("RotationsInEnvironment = %d %v", n, err)
		}
		if n, err := rows.RotationsInProject(ctx, projectID); n != 0 || err != nil {
			t.Fatalf("RotationsInProject = %d %v", n, err)
		}
	})

	t.Run("finds a folder the restore would take past the import limit", func(t *testing.T) {
		staging := newEnv("staging", 3)
		prodRoot := rootFolder(prod)
		// prod's root imports dev once and staging once; dev is the environment being restored.
		exec(`INSERT INTO secret_imports ("folderId", "importEnv", "importPath", position) VALUES ($1, $2, '/', 1), ($1, $3, '/', 2)`,
			prodRoot, dev, staging)
		exec(`UPDATE project_environments SET "deleteAfter" = now() + interval '1 day' WHERE id = $1`, dev)

		total, found, err := rows.ImportsPastLimit(ctx, dev, 1)
		if err != nil || !found || total != 2 {
			t.Fatalf("limit 1: %d %v %v", total, found, err)
		}
		if _, found, err := rows.ImportsPastLimit(ctx, dev, 2); found || err != nil {
			t.Fatalf("limit 2: %v %v", found, err)
		}
	})
}
