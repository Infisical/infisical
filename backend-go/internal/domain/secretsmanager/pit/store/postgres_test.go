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

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	pittest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), &pgFixtures{db: db, envOf: map[uuid.UUID]uuid.UUID{}})
}
