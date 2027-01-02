//go:build integration

package store_test

import (
	"context"
	"io"
	"log/slog"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/organizations/models"
	"github.com/infisical/api/internal/domain/platform/organizations/service"
	"github.com/infisical/api/internal/domain/platform/organizations/store"
	organizationstest "github.com/infisical/api/internal/domain/platform/organizations/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	organizationstest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), func(t *testing.T, seed organizationstest.Seed) uuid.UUID {
		var rootOrgID *uuid.UUID
		if seed.RootOrgID != uuid.Nil {
			rootOrgID = &seed.RootOrgID
		}
		parentOrgID := rootOrgID
		if seed.ParentOrgID != uuid.Nil {
			parentOrgID = &seed.ParentOrgID
		}
		var userTokenExpiration *string
		if seed.UserTokenExpiration != "" {
			userTokenExpiration = &seed.UserTokenExpiration
		}
		var id uuid.UUID
		err := db.Primary().QueryRow(context.Background(), `
			INSERT INTO organizations (name, slug, "rootOrgId", "parentOrgId", "shouldUseNewPrivilegeSystem", "userTokenExpiration", "enforceMfa")
			VALUES ($1, $1, $2, $3, $4, $5, $6) RETURNING id`,
			seed.Name, rootOrgID, parentOrgID, !seed.OnOldPrivilegeSystem, userTokenExpiration, seed.EnforceMfa).Scan(&id)
		require.NoError(t, err)
		return id
	})
}

func TestPostgresStore_BillingAndRejectedSettings(t *testing.T) {
	db := pgtest.New(t)
	ctx := context.Background()
	conn := db.Primary()
	st := store.NewPostgres(pgtx.PoolConn(db))
	root, sub := uuid.New(), uuid.New()
	_, err := conn.Exec(ctx, `INSERT INTO organizations (id, name, slug, "rootOrgId", "parentOrgId")
		VALUES ($1, 'root', 'root', NULL, NULL), ($2, 'sub', 'sub', $1, $1)`, root, sub)
	require.NoError(t, err)

	secretProject, pamProject, deletedProject := uuid.NewString(), uuid.NewString(), uuid.NewString()
	_, err = conn.Exec(ctx, `INSERT INTO projects (id, name, slug, "orgId", type, "deleteAfter") VALUES
		($1, 'secret', 'secret', $4, 'secret-manager', NULL), ($2, 'pam', 'pam', $4, 'pam', NULL),
		($3, 'deleted', 'deleted', $4, 'kms', now())`, secretProject, pamProject, deletedProject, sub)
	require.NoError(t, err)

	projectless, ghost, unaccepted, pamOnly, viaGroup, pending := uuid.New(), uuid.New(), uuid.New(), uuid.New(), uuid.New(), uuid.New()
	_, err = conn.Exec(ctx, `INSERT INTO users (id, username, "isAccepted", "isGhost") VALUES
		($1, 'projectless', true, false), ($2, 'ghost', true, true), ($3, 'unaccepted', false, false),
		($4, 'pam-only', true, false), ($5, 'in-group', true, false), ($6, 'pending-group', true, false)`,
		projectless, ghost, unaccepted, pamOnly, viaGroup, pending)
	require.NoError(t, err)

	billable, notBillable, orgOwned := uuid.New(), uuid.New(), uuid.New()
	_, err = conn.Exec(ctx, `INSERT INTO identities (id, name, "orgId", "projectId") VALUES
		($1, 'billable', $4, $5), ($2, 'not-billable', $4, $5), ($3, 'org-owned', $4, NULL)`,
		billable, notBillable, orgOwned, sub, pamProject)
	require.NoError(t, err)

	group := uuid.New()
	_, err = conn.Exec(ctx, `INSERT INTO groups (id, name, slug, "orgId") VALUES ($1, 'group', 'group', $2)`, group, root)
	require.NoError(t, err)
	_, err = conn.Exec(ctx, `INSERT INTO user_group_membership ("userId", "groupId", "isPending") VALUES
		($1, $3, false), ($2, $3, true)`, viaGroup, pending, group)
	require.NoError(t, err)
	_, err = conn.Exec(ctx, `INSERT INTO identity_group_membership ("identityId", "groupId") VALUES ($1, $2)`, billable, group)
	require.NoError(t, err)
	_, err = conn.Exec(ctx, `INSERT INTO memberships (scope, "actorUserId", "scopeOrgId")
		SELECT 'organization', id, $1 FROM users WHERE id = ANY($2)`, root,
		[]uuid.UUID{projectless, ghost, unaccepted, pamOnly, viaGroup, pending})
	require.NoError(t, err)
	_, err = conn.Exec(ctx, `INSERT INTO memberships (scope, "actorUserId", "actorIdentityId", "actorGroupId", "scopeOrgId", "scopeProjectId") VALUES
		('project', $1, NULL, NULL, $7, $8), ('project', $2, NULL, NULL, $7, $8),
		('project', $3, NULL, NULL, $7, $9), ('project', NULL, $4, NULL, $7, $8),
		('project', NULL, $5, NULL, $7, $8), ('project', NULL, NULL, $6, $7, $10)`,
		pamOnly, pending, projectless, billable, notBillable, group, sub, pamProject, deletedProject, secretProject)
	require.NoError(t, err)

	counts, err := st.CountBillableOrgActors(ctx, &root)
	require.NoError(t, err)
	require.Equal(t, models.BillableActors{Users: 2, Identities: 2}, counts)
	instance, err := st.CountBillableOrgActors(ctx, nil)
	require.NoError(t, err)
	require.Equal(t, counts, instance)
	breakdown, err := st.GetBillableIdentityOwnershipBreakdown(ctx, &root)
	require.NoError(t, err)
	require.ElementsMatch(t, []models.IdentityOwnership{{OrgID: sub, ProjectID: &pamProject, Count: 1}, {OrgID: sub, Count: 1}}, breakdown)

	runner := pgtx.NewRunner(db, store.NewPostgres)
	svc := service.New(ctx, slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{Store: st, Tx: runner})
	err = runner.Run(ctx, func(ctx context.Context, _ store.Store, tx *pgtx.Tx) error {
		locked, err := svc.Within(tx).LockAndCountBillableOrgActors(ctx, &sub)
		require.NoError(t, err)
		require.Equal(t, &counts, locked)
		return nil
	})
	require.NoError(t, err)

	before, err := st.FindAiSettings(ctx, root)
	require.NoError(t, err)
	missing := uuid.New()
	model := "example-model"
	saved, err := st.UpdateAiSettings(ctx, root, models.AiSettings{ConnectionID: &missing, Model: &model})
	require.Error(t, err)
	require.False(t, saved)
	after, err := st.FindAiSettings(ctx, root)
	require.NoError(t, err)
	require.Equal(t, before, after)
}
