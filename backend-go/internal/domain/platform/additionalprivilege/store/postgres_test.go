//go:build integration

package store_test

import (
	"context"
	"errors"
	"testing"

	"github.com/google/uuid"
	"github.com/infisical/api/internal/domain/platform/additionalprivilege/store"
	additionalprivilegetest "github.com/infisical/api/internal/domain/platform/additionalprivilege/testing"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/stretchr/testify/require"
)

type fixtures struct{ db pg.DB }

func (f fixtures) CreateProjects(t *testing.T) (uuid.UUID, uuid.UUID, string, string) {
	t.Helper()
	ctx := t.Context()
	org, other := uuid.MustParse(pgtest.NewOrg(t, f.db)), uuid.MustParse(pgtest.NewOrg(t, f.db))
	_, err := f.db.Primary().Exec(ctx, `UPDATE organizations SET "shouldUseNewPrivilegeSystem"=false WHERE id=$1`, org)
	require.NoError(t, err)
	var id, otherID string
	const insert = `INSERT INTO projects (name, slug, "orgId", type, "isLegacyAdditionalPrivilegesEnabled")
 VALUES ('Legacy','legacy',$1,'secret-manager',$2) RETURNING id`
	require.NoError(t, f.db.Primary().QueryRow(ctx, insert, org, true).Scan(&id))
	require.NoError(t, f.db.Primary().QueryRow(ctx, insert, other, false).Scan(&otherID))
	_, err = f.db.Primary().Exec(ctx, `INSERT INTO projects (name, slug, "orgId", type, "deleteAfter") VALUES ('Deleted','deleted',$1,'secret-manager',now())`, org)
	require.NoError(t, err)
	return org, other, id, otherID
}

func TestPostgresStore(t *testing.T) {
	db := pgtest.New(t)
	additionalprivilegetest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), fixtures{db})
}

func TestApprovalGrants_CloseWithinTransaction(t *testing.T) {
	db := pgtest.New(t)
	_, _, projectID, _ := (fixtures{db}).CreateProjects(t)
	ctx := t.Context()
	active, untouched, expired := uuid.New(), uuid.New(), uuid.New()
	_, err := db.Primary().Exec(ctx, `INSERT INTO approval_request_grants (id,"projectId",status,type,attributes)
 VALUES ($1,$4,'active','secret-access','{}'),($2,$4,'active','secret-access','{}'),($3,$4,'expired','secret-access','{}')`, active, untouched, expired, projectID)
	require.NoError(t, err)
	grants := store.NewApprovalGrants(db)
	run := pgtx.NewRunner(db, func(conn pgtx.Conn) pgtx.Conn { return conn })
	closeGrants := func(result error) error {
		return run.Run(ctx, func(ctx context.Context, _ pgtx.Conn, tx *pgtx.Tx) error {
			if err := grants.CloseDeletedPrivilegeGrants(ctx, tx, []uuid.UUID{active, expired, uuid.New()}); err != nil {
				return err
			}
			return result
		})
	}
	require.NoError(t, grants.CloseDeletedPrivilegeGrants(ctx, nil, nil))
	assertStatus := func(id uuid.UUID, status string, revoked bool) {
		t.Helper()
		var got string
		var hasRevocationTime bool
		require.NoError(t, db.Primary().QueryRow(ctx, `SELECT status,"revokedAt" IS NOT NULL FROM approval_request_grants WHERE id=$1`, id).Scan(&got, &hasRevocationTime))
		require.Equal(t, status, got)
		require.Equal(t, revoked, hasRevocationTime)
	}
	rollback := errors.New("rollback")
	require.ErrorIs(t, closeGrants(rollback), rollback)
	assertStatus(active, "active", false)
	require.NoError(t, closeGrants(nil))
	assertStatus(active, "revoked", true)
	assertStatus(untouched, "active", false)
	assertStatus(expired, "expired", false)
}
