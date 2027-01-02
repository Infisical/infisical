//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/projectfoldergrant/models"
	"github.com/infisical/api/internal/domain/platform/projectfoldergrant/store"
	projectfoldergranttest "github.com/infisical/api/internal/domain/platform/projectfoldergrant/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStoreContract(t *testing.T) {
	db := pgtest.New(t)
	ctx := t.Context()
	pool := db.Primary()
	source, target := pgtest.NewProject(t, db), pgtest.NewProject(t, db)
	var sourceName, sourceSlug, targetName, targetSlug string
	require.NoError(t, pool.QueryRow(ctx, `SELECT name, slug FROM projects WHERE id = $1`, source).Scan(&sourceName, &sourceSlug))
	require.NoError(t, pool.QueryRow(ctx, `SELECT name, slug FROM projects WHERE id = $1`, target).Scan(&targetName, &targetSlug))
	sourceEnv, targetEnv, sourceFolder, targetFolder := uuid.New(), uuid.New(), uuid.New(), uuid.New()
	exec := func(query string, args ...any) {
		t.Helper()
		_, err := pool.Exec(ctx, query, args...)
		require.NoError(t, err)
	}
	exec(`INSERT INTO project_environments (id, name, slug, "position", "projectId") VALUES
		($1, 'Production', 'prod', 1, $2), ($3, 'Development', 'dev', 1, $4)`, sourceEnv, source, targetEnv, target)
	exec(`INSERT INTO secret_folders (id, name, "envId") VALUES ($1, 'root', $2), ($3, 'root', $4)`, sourceFolder, sourceEnv, targetFolder, targetEnv)
	exec(`INSERT INTO secret_imports ("folderId", "importEnv", "importPath", "position") VALUES ($1, $2, '/', 1), ($1, $2, '/other', 2)`, targetFolder, sourceEnv)
	targetSecret := uuid.New()
	exec(`INSERT INTO secrets_v2 (id, "folderId", key) VALUES ($1, $2, 'TARGET'), ($3, $4, 'SOURCE')`, targetSecret, targetFolder, uuid.New(), sourceFolder)
	exec(`INSERT INTO secret_references_v2 (environment, "secretPath", "secretKey", "secretId", "targetProjectSlug")
		VALUES ('prod', '/', 'SOURCE', $1, $2), ('other', '/', 'SOURCE', $1, $2)`, targetSecret, sourceSlug)
	common := models.Listing{FolderName: "root", EnvironmentName: "Production", EnvironmentSlug: "prod", SecretCount: 1}
	outgoing, incoming := common, common
	outgoing.OtherProjectName, outgoing.OtherProjectSlug = targetName, targetSlug
	incoming.OtherProjectName, incoming.OtherProjectSlug = sourceName, sourceSlug
	projectfoldergranttest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), projectfoldergranttest.Fixtures{
		Source: source, Target: target, Folder: sourceFolder, Outgoing: outgoing, Incoming: incoming,
		Query: store.UsageQuery{TargetProjectID: target, SourceProjectSlug: sourceSlug, SourceEnvironmentID: sourceEnv, SourceEnvironmentSlug: "prod", SourcePath: "/"},
		Usage: models.Usage{ImportCount: 1, ReferenceCount: 1},
	})
}
