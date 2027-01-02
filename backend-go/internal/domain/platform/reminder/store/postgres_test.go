//go:build integration

package store_test

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/reminder/store"
	remindertest "github.com/infisical/api/internal/domain/platform/reminder/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStoreContract(t *testing.T) {
	db := pgtest.New(t)
	project := pgtest.NewProject(t, db)
	var org, env, folder, secret string
	q := db.Primary()
	ctx := t.Context()
	require.NoError(t, q.QueryRow(ctx, `SELECT "orgId" FROM projects WHERE id=$1`, project).Scan(&org))
	require.NoError(t, q.QueryRow(ctx, `INSERT INTO project_environments (name,slug,position,"projectId") VALUES ('Production','prod',0,$1) RETURNING id::text`, project).Scan(&env))
	require.NoError(t, q.QueryRow(ctx, `INSERT INTO secret_folders (name,"envId") VALUES ('root',$1) RETURNING id::text`, env).Scan(&folder))
	require.NoError(t, q.QueryRow(ctx, `INSERT INTO secrets_v2 (key,"folderId") VALUES ('TEST_SECRET',$1) RETURNING id::text`, folder).Scan(&secret))
	remindertest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), secret, remindertest.Scope{OrgID: org, ProjectID: project})
}
