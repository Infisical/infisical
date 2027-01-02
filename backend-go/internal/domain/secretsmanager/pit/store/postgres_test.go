//go:build integration

package store_test

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/secretsmanager/pit/store"
	pittest "github.com/infisical/api/internal/domain/secretsmanager/pit/testing"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type pgFixtures struct {
	db    pg.DB
	envOf map[uuid.UUID]uuid.UUID
}

func (f *pgFixtures) Folder(t *testing.T) uuid.UUID {
	ctx := context.Background()
	projectID := pgtest.NewProject(t, f.db)
	var envID, folderID uuid.UUID
	require.NoError(t, f.db.Primary().QueryRow(ctx, `INSERT INTO project_environments (name, slug, position, "projectId")
		VALUES ('Dev', @slug, 1, @projectId) RETURNING id`, pgx.NamedArgs{"slug": "dev-" + uuid.NewString()[:8], "projectId": projectID}).Scan(&envID))
	require.NoError(t, f.db.Primary().QueryRow(ctx, `INSERT INTO secret_folders (name, "envId", version) VALUES ('root', @envId, 1) RETURNING id`,
		pgx.NamedArgs{"envId": envID}).Scan(&folderID))
	f.envOf[folderID] = envID
	return folderID
}

func (f *pgFixtures) Commit(t *testing.T, folderID uuid.UUID, spec pittest.CommitSpec) uuid.UUID {
	ctx := context.Background()
	q := f.db.Primary()
	meta, err := json.Marshal(map[string]string{"id": spec.ActorID, "name": spec.ActorName})
	require.NoError(t, err)
	var message *string
	if spec.Message != "" {
		message = &spec.Message
	}
	var commitID uuid.UUID
	require.NoError(t, q.QueryRow(ctx, `INSERT INTO folder_commits ("actorMetadata", "actorType", message, "folderId", "envId", "createdAt")
		VALUES (@meta, @actorType, @message, @folderId, @envId, @createdAt) RETURNING id`, pgx.NamedArgs{
		"meta": meta, "actorType": spec.ActorType, "message": message, "folderId": folderID, "envId": f.envOf[folderID], "createdAt": spec.CreatedAt,
	}).Scan(&commitID))
	for _, ch := range spec.Changes {
		var secretVersionID, folderVersionID *uuid.UUID
		var id uuid.UUID
		if ch.Secret {
			kind, userID := "shared", (*uuid.UUID)(nil)
			if ch.Personal {
				kind = "personal"
			}
			require.NoError(t, q.QueryRow(ctx, `INSERT INTO secret_versions_v2 (key, "secretId", "folderId", type, "userId", version)
				VALUES (@key, @secretId, @folderId, @type, @userId, 1) RETURNING id`, pgx.NamedArgs{
				"key": ch.Name, "secretId": uuid.New(), "folderId": folderID, "type": kind, "userId": userID,
			}).Scan(&id))
			secretVersionID = &id
		} else {
			require.NoError(t, q.QueryRow(ctx, `INSERT INTO secret_folder_versions (name, "envId", "folderId", version)
				VALUES (@name, @envId, @folderId, 1) RETURNING id`, pgx.NamedArgs{"name": ch.Name, "envId": f.envOf[folderID], "folderId": uuid.New()}).Scan(&id))
			folderVersionID = &id
		}
		_, err := q.Exec(ctx, `INSERT INTO folder_commit_changes ("folderCommitId", "changeType", "isUpdate", "secretVersionId", "folderVersionId")
			VALUES (@commitId, @changeType, @isUpdate, @secretVersionId, @folderVersionId)`, pgx.NamedArgs{
			"commitId": commitID, "changeType": string(ch.ChangeType), "isUpdate": ch.IsUpdate, "secretVersionId": secretVersionID, "folderVersionId": folderVersionID,
		})
		require.NoError(t, err)
	}
	return commitID
}

func (f *pgFixtures) History(t *testing.T) pittest.HistorySeed {
	ctx := context.Background()
	q := f.db.Primary()
	folderID := f.Folder(t)
	envID := f.envOf[folderID]
	var projectID string
	require.NoError(t, q.QueryRow(ctx, `SELECT "projectId" FROM project_environments WHERE id = @id`, pgx.NamedArgs{"id": envID}).Scan(&projectID))
	seed := pittest.HistorySeed{ProjectID: projectID, FolderID: folderID, SecretKey: "DB_URL", FolderName: "nested"}
	require.NoError(t, q.QueryRow(ctx, `INSERT INTO secrets_v2 (key, "folderId", version) VALUES (@key, @folderId, 2) RETURNING id`,
		pgx.NamedArgs{"key": seed.SecretKey, "folderId": folderID}).Scan(&seed.SecretID))
	require.NoError(t, q.QueryRow(ctx, `INSERT INTO secret_folders (name, "envId", "parentId", version) VALUES (@name, @envId, @parentId, 2) RETURNING id`,
		pgx.NamedArgs{"name": seed.FolderName, "envId": envID, "parentId": folderID}).Scan(&seed.ChangedFolder))
	var tagID uuid.UUID
	require.NoError(t, q.QueryRow(ctx, `INSERT INTO secret_tags (slug, color, "projectId") VALUES ('prod', '#fff', @projectId) RETURNING id`,
		pgx.NamedArgs{"projectId": projectID}).Scan(&tagID))
	var secretVersionID, folderVersionID uuid.UUID
	for v := 1; v <= 2; v++ {
		var id uuid.UUID
		require.NoError(t, q.QueryRow(ctx, `INSERT INTO secret_versions_v2 (key, "secretId", "folderId", version, "createdAt")
			VALUES (@key, @secretId, @folderId, @version, now() + make_interval(mins => @version)) RETURNING id`, pgx.NamedArgs{
			"key": seed.SecretKey, "secretId": seed.SecretID, "folderId": folderID, "version": v,
		}).Scan(&id))
		require.NoError(t, q.QueryRow(ctx, `INSERT INTO secret_folder_versions (name, "envId", "folderId", version)
			VALUES (@name, @envId, @folderId, @version) RETURNING id`, pgx.NamedArgs{
			"name": seed.FolderName, "envId": envID, "folderId": seed.ChangedFolder, "version": v,
		}).Scan(&folderVersionID))
		secretVersionID = id
	}
	_, err := q.Exec(ctx, `INSERT INTO secret_version_v2_tag_junction ("secret_versions_v2Id", "secret_tagsId") VALUES (@v, @t)`,
		pgx.NamedArgs{"v": secretVersionID, "t": tagID})
	require.NoError(t, err)
	require.NoError(t, q.QueryRow(ctx, `INSERT INTO folder_commits ("actorMetadata", "actorType", "folderId", "envId")
		VALUES ('{}', 'user', @folderId, @envId) RETURNING id`, pgx.NamedArgs{"folderId": folderID, "envId": envID}).Scan(&seed.CommitID))
	_, err = q.Exec(ctx, `INSERT INTO folder_commit_changes ("folderCommitId", "changeType", "isUpdate", "secretVersionId", "folderVersionId")
		VALUES (@c, 'add', true, @sv, NULL), (@c, 'add', true, NULL, @fv)`, pgx.NamedArgs{"c": seed.CommitID, "sv": secretVersionID, "fv": folderVersionID})
	require.NoError(t, err)
	return seed
}

func (f *pgFixtures) Versions(t *testing.T) pittest.VersionSeed {
	ctx := context.Background()
	q := f.db.Primary()
	folderID := f.Folder(t)
	seed := pittest.VersionSeed{FolderID: folderID}
	require.NoError(t, q.QueryRow(ctx, `INSERT INTO users (username) VALUES (@u) RETURNING id`, pgx.NamedArgs{"u": uuid.NewString()}).Scan(&seed.UserID))
	require.NoError(t, q.QueryRow(ctx, `SELECT "projectId" FROM project_environments WHERE id = @id`, pgx.NamedArgs{"id": f.envOf[folderID]}).Scan(&seed.ProjectID))
	require.NoError(t, q.QueryRow(ctx, `INSERT INTO secrets_v2 (key, "folderId", version) VALUES ('DB_URL', @folderId, 3) RETURNING id`,
		pgx.NamedArgs{"folderId": folderID}).Scan(&seed.SecretID))
	var tagID uuid.UUID
	require.NoError(t, q.QueryRow(ctx, `INSERT INTO secret_tags (slug, color, "projectId") VALUES ('prod', '#fff', @projectId) RETURNING id`,
		pgx.NamedArgs{"projectId": seed.ProjectID}).Scan(&tagID))
	_, err := q.Exec(ctx, `INSERT INTO secret_v2_tag_junction ("secrets_v2Id", "secret_tagsId") VALUES (@s, @t)`, pgx.NamedArgs{"s": seed.SecretID, "t": tagID})
	require.NoError(t, err)
	for v := 1; v <= 3; v++ {
		var id uuid.UUID
		require.NoError(t, q.QueryRow(ctx, `INSERT INTO secret_versions_v2 (key, "secretId", "folderId", version, "secretValueBlindIndex", "createdAt")
			VALUES ('DB_URL', @secretId, @folderId, @version, 'bi', now() + make_interval(mins => @version)) RETURNING id`,
			pgx.NamedArgs{"secretId": seed.SecretID, "folderId": folderID, "version": v}).Scan(&id))
		seed.Versions = append(seed.Versions, id)
	}
	_, err = q.Exec(ctx, `INSERT INTO secret_version_v2_tag_junction ("secret_versions_v2Id", "secret_tagsId") VALUES (@v, @t)`,
		pgx.NamedArgs{"v": seed.Versions[1], "t": tagID})
	require.NoError(t, err)
	otherFolder := f.Folder(t)
	var otherSecret uuid.UUID
	require.NoError(t, q.QueryRow(ctx, `INSERT INTO secrets_v2 (key, "folderId", version) VALUES ('DB_URL', @folderId, 1) RETURNING id`,
		pgx.NamedArgs{"folderId": otherFolder}).Scan(&otherSecret))
	require.NoError(t, q.QueryRow(ctx, `INSERT INTO secret_versions_v2 (key, "secretId", "folderId", version, "parentVersionId")
		VALUES ('DB_URL', @secretId, @folderId, 1, @parent) RETURNING id`,
		pgx.NamedArgs{"secretId": otherSecret, "folderId": otherFolder, "parent": seed.Versions[0]}).Scan(&seed.Replica))
	return seed
}

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	pittest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), &pgFixtures{db: db, envOf: map[uuid.UUID]uuid.UUID{}})
}
