//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/orgmembership/store"
	orgmembershiptest "github.com/infisical/api/internal/domain/platform/orgmembership/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresContract(t *testing.T) {
	db := pgtest.New(t)
	root, org, group, id, user, um := uuid.New(), uuid.New(), uuid.New(), uuid.New(), uuid.New(), uuid.New()
	_, err := db.Primary().Exec(t.Context(), `WITH root AS (
 INSERT INTO organizations (id,name,slug) VALUES (@root,'Root','root') RETURNING id
 ), sub AS (
 INSERT INTO organizations (id,name,slug,"rootOrgId","parentOrgId") SELECT @org,'Sub','sub',id,id FROM root RETURNING id
 ), grp AS (
 INSERT INTO groups (id,"orgId",name,slug) SELECT @group,id,'Group','group' FROM root RETURNING id
 ), usr AS (
 INSERT INTO users (id,username) VALUES (@user,'member') RETURNING id
 ), link AS (
 INSERT INTO memberships (id,scope,"scopeOrgId","actorGroupId") SELECT @id,'organization',sub.id,grp.id FROM sub,grp RETURNING id
 ), member AS (
 INSERT INTO memberships (id,scope,"scopeOrgId","actorUserId") SELECT @um,'organization',root.id,usr.id FROM root,usr RETURNING id
 ) INSERT INTO membership_roles ("membershipId",role) SELECT id,'member' FROM member`,
		pgx.NamedArgs{"root": root, "org": org, "group": group, "id": id, "user": user, "um": um})
	require.NoError(t, err)
	orgmembershiptest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), org, group, id, um)
}
