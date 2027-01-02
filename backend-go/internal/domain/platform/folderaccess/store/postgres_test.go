//go:build integration

package store_test

import (
	"log/slog"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/folderaccess/models"
	"github.com/infisical/api/internal/domain/platform/folderaccess/store"
	folderaccesstest "github.com/infisical/api/internal/domain/platform/folderaccess/testing"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore(t *testing.T) {
	db := pgtest.New(t)
	project := pgtest.NewProject(t, db)
	ctx := t.Context()
	q := db.Primary()
	var env, root, folder, user, identity uuid.UUID
	require.NoError(t, q.QueryRow(ctx, `INSERT INTO project_environments (name,slug,"position","projectId") VALUES('Development','dev',1,$1) RETURNING id`, project).Scan(&env))
	require.NoError(t, q.QueryRow(ctx, `INSERT INTO secret_folders(name,"envId") VALUES('root',$1) RETURNING id`, env).Scan(&root))
	require.NoError(t, q.QueryRow(ctx, `INSERT INTO secret_folders(name,"envId","parentId") VALUES('nested',$1,$2) RETURNING id`, env, root).Scan(&folder))
	require.NoError(t, q.QueryRow(ctx, `INSERT INTO users(username) VALUES('folder-contract-user') RETURNING id`).Scan(&user))
	require.NoError(t, q.QueryRow(ctx, `INSERT INTO identities("orgId",name) SELECT "orgId",'folder-contract-identity' FROM projects WHERE id=$1 RETURNING id`, project).Scan(&identity))
	counters := keystore.NewPgKeyValueStore(db, slog.Default())
	folderaccesstest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db), counters), project, models.Folder{ID: folder, Environment: "dev", Path: "/nested"}, user, identity)
	n, err := counters.FindOneInt(ctx, keystore.PrefixProjectFolderPermissionVersion(project), nil)
	require.NoError(t, err)
	require.EqualValues(t, 2, n)
	var org, membership uuid.UUID
	require.NoError(t, q.QueryRow(ctx, `SELECT "orgId" FROM projects WHERE id=$1`, project).Scan(&org))
	require.NoError(t, q.QueryRow(ctx, `INSERT INTO memberships(scope,"scopeOrgId","scopeProjectId","actorUserId","isActive")
		VALUES('project',$1,$2,$3,true) RETURNING id`, org, project, user).Scan(&membership))
	roster := store.NewRoster(pgtx.PoolConn(db))
	members, count, err := roster.Page(ctx, org, project, access.ActorUser, 50, 0, "contract")
	require.NoError(t, err)
	require.Equal(t, 1, count)
	require.Equal(t, []models.Member{{ID: user, MembershipID: &membership, Name: "folder-contract-user"}}, members)
	members, count, err = roster.Page(ctx, org, project, access.ActorUser, 50, 1, "")
	require.NoError(t, err)
	require.Equal(t, 1, count)
	require.Empty(t, members)
	members, count, err = roster.Page(ctx, org, project, access.ActorIdentity, 50, 0, "")
	require.NoError(t, err)
	require.Zero(t, count)
	require.Empty(t, members)
}
