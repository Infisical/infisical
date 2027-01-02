//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/resourcemetadata/store"
	resourcemetadatatest "github.com/infisical/api/internal/domain/platform/resourcemetadata/testing"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type fixtures struct {
	db      pg.DB
	folders map[string]uuid.UUID
}

func (f *fixtures) NewProject(t *testing.T) (uuid.UUID, string) {
	projectID := pgtest.NewProject(t, f.db)
	var orgID uuid.UUID
	require.NoError(t, f.db.Primary().QueryRow(t.Context(), `SELECT "orgId" FROM projects WHERE id = $1`, projectID).Scan(&orgID))
	return orgID, projectID
}

// folder returns a child of the environment's root folder, creating the environment on first use.
func (f *fixtures) folder(t *testing.T, projectID, environment string, reserved bool) uuid.UUID {
	key := projectID + "/" + environment
	if reserved {
		key += "/reserved"
	}
	if id, ok := f.folders[key]; ok {
		return id
	}
	db, ctx := f.db.Primary(), t.Context()
	var envID, rootID, folderID uuid.UUID
	err := db.QueryRow(ctx, `SELECT id FROM project_environments WHERE "projectId" = $1 AND slug = $2`, projectID, environment).Scan(&envID)
	if err != nil {
		require.NoError(t, db.QueryRow(ctx,
			`INSERT INTO project_environments (name, slug, position, "projectId") 
			 SELECT $2::text, $2::text, count(*) + 1, $1::text FROM project_environments WHERE "projectId" = $1::text RETURNING id`,
			projectID, environment).Scan(&envID))
		require.NoError(t, db.QueryRow(ctx,
			`INSERT INTO secret_folders (name, "envId") VALUES ('root', $1) RETURNING id`, envID).Scan(&rootID))
	} else {
		require.NoError(t, db.QueryRow(ctx,
			`SELECT id FROM secret_folders WHERE "envId" = $1 AND "parentId" IS NULL`, envID).Scan(&rootID))
	}
	name := "app"
	if reserved {
		name = "__reserve_replication_x"
	}
	require.NoError(t, db.QueryRow(ctx,
		`INSERT INTO secret_folders (name, "envId", "parentId", "isReserved") VALUES ($1, $2, $3, $4) RETURNING id`,
		name, envID, rootID, reserved).Scan(&folderID))
	f.folders[key] = folderID
	return folderID
}

func (f *fixtures) NewSecret(t *testing.T, seed resourcemetadatatest.SecretSeed) (uuid.UUID, uuid.UUID) {
	if seed.Environment == "" {
		seed.Environment = "dev"
	}
	db, ctx := f.db.Primary(), t.Context()
	folderID := f.folder(t, seed.ProjectID, seed.Environment, seed.Reserved)
	secretType := "shared"
	if seed.Personal {
		secretType = "personal"
	}
	var secretID uuid.UUID
	require.NoError(t, db.QueryRow(ctx,
		`INSERT INTO secrets_v2 (key, type, "folderId") VALUES ($1, $2, $3) RETURNING id`, seed.Key, secretType, folderID).Scan(&secretID))
	for _, slug := range seed.TagSlugs {
		var tagID uuid.UUID
		err := db.QueryRow(ctx, `SELECT id FROM secret_tags WHERE "projectId" = $1 AND slug = $2`, seed.ProjectID, slug).Scan(&tagID)
		if err != nil {
			require.NoError(t, db.QueryRow(ctx,
				`INSERT INTO secret_tags (slug, "projectId") VALUES ($1, $2) RETURNING id`, slug, seed.ProjectID).Scan(&tagID))
		}
		_, err = db.Exec(ctx, `INSERT INTO secret_v2_tag_junction ("secrets_v2Id", "secret_tagsId") VALUES ($1, $2)`, secretID, tagID)
		require.NoError(t, err)
	}
	return secretID, folderID
}

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	resourcemetadatatest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), &fixtures{db: db, folders: map[string]uuid.UUID{}})
}
