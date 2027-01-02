package server

import (
	"context"

	"github.com/jackc/pgx/v5"

	useraccountmodels "github.com/infisical/api/internal/domain/platform/useraccount/models"
	useraccountservice "github.com/infisical/api/internal/domain/platform/useraccount/service"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// TODO(port): access-control, organizations — replace with membershipService and organizationsService reads
// (listUserOrgMemberships, listRootOrgTrees, pageSignInUserIds, listOrgsWhereUserIsLastRoleHolder, listOrgNames)
// once they are on the base branch. Reads go to the primary because the answer guards a delete.
type userAccountDeletionFacts struct{ conn pgtx.Conn }

// signInMembership is an active org row that is not a pending invitation (OrgMembershipState.allowsSignIn).
const signInMembership = `m.scope = 'organization' AND m."isActive" = true AND (m.status IS NULL OR m.status <> 'invited')`

func (d userAccountDeletionFacts) ListSignInOrgIDs(ctx context.Context, userID string) ([]string, error) {
	rows, err := d.conn.Reader(pgtx.Primary).Query(ctx,
		`SELECT m."scopeOrgId"::text FROM memberships m WHERE m."actorUserId" = @userId AND `+signInMembership,
		pgx.NamedArgs{"userId": userID})
	if err != nil {
		return nil, errutil.DatabaseErr("List user org memberships").WithErr(err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, errutil.DatabaseErr("List user org memberships").WithErr(err)
	}
	return ids, nil
}

func (d userAccountDeletionFacts) ListRootOrgTrees(ctx context.Context, orgIDs []string) ([]useraccountservice.OrgTree, error) {
	rows, err := d.conn.Reader(pgtx.Primary).Query(ctx, `
		SELECT root.id::text, root.name, sub.id::text FROM organizations root
		LEFT JOIN organizations sub ON sub."rootOrgId" = root.id
		WHERE root.id = ANY(@orgIds::uuid[]) AND root."rootOrgId" IS NULL`,
		pgx.NamedArgs{"orgIds": orgIDs})
	if err != nil {
		return nil, errutil.DatabaseErr("List root org trees").WithErr(err)
	}
	defer rows.Close()
	var trees []useraccountservice.OrgTree
	index := map[string]int{}
	for rows.Next() {
		var id, name string
		var subOrgID *string
		if err := rows.Scan(&id, &name, &subOrgID); err != nil {
			return nil, errutil.DatabaseErr("List root org trees").WithErr(err)
		}
		i, ok := index[id]
		if !ok {
			i = len(trees)
			index[id] = i
			trees = append(trees, useraccountservice.OrgTree{ID: id, Name: name, OrgIDs: []string{id}})
		}
		if subOrgID != nil {
			trees[i].OrgIDs = append(trees[i].OrgIDs, *subOrgID)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("List root org trees").WithErr(err)
	}
	return trees, nil
}

func (d userAccountDeletionFacts) HasOtherSignInUser(ctx context.Context, orgIDs []string, userID string) (bool, error) {
	var exists bool
	err := d.conn.Reader(pgtx.Primary).QueryRow(ctx, `
		SELECT EXISTS (
			SELECT 1 FROM (
				SELECT m."actorUserId" AS "userId" FROM memberships m
				WHERE m."scopeOrgId" = ANY(@orgIds::uuid[]) AND m."actorUserId" IS NOT NULL
					AND m."actorUserId" <> @userId AND `+signInMembership+`
				UNION
				SELECT g."userId" FROM memberships m JOIN user_group_membership g ON g."groupId" = m."actorGroupId"
				WHERE m."scopeOrgId" = ANY(@orgIds::uuid[]) AND g."userId" <> @userId AND `+signInMembership+`
			) sign_in JOIN users u ON u.id = sign_in."userId" WHERE u."isGhost" = false
		)`, pgx.NamedArgs{"orgIds": orgIDs, "userId": userID}).Scan(&exists)
	if err != nil {
		return false, errutil.DatabaseErr("Find other sign-in users").WithErr(err)
	}
	return exists, nil
}

func (d userAccountDeletionFacts) ListOrgsWhereLastAdmin(ctx context.Context, userID string) ([]useraccountmodels.AdminOrg, error) {
	rows, err := d.conn.Reader(pgtx.Primary).Query(ctx, `
		SELECT o.id::text, o.name, coalesce(o."rootOrgId"::text, '') FROM organizations o
		WHERE o.id IN (
			SELECT own."scopeOrgId" FROM memberships own
			JOIN membership_roles own_role ON own_role."membershipId" = own.id
			WHERE own."actorUserId" = @userId AND own."isActive" = true AND own.scope = 'organization'
				AND own_role.role = 'admin' AND own_role."isTemporary" = false
				AND (own.status IS NULL OR own.status <> 'invited')
				AND NOT EXISTS (
					SELECT 1 FROM memberships other
					JOIN membership_roles other_role ON other_role."membershipId" = other.id
					WHERE other."scopeOrgId" = own."scopeOrgId" AND other.id <> own.id
						AND other."actorUserId" IS NOT NULL AND other."isActive" = true AND other.scope = 'organization'
						AND other_role.role = 'admin' AND other_role."isTemporary" = false
				)
		)`, pgx.NamedArgs{"userId": userID})
	if err != nil {
		return nil, errutil.DatabaseErr("List orgs where user is last admin").WithErr(err)
	}
	orgs, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (useraccountmodels.AdminOrg, error) {
		var org useraccountmodels.AdminOrg
		err := row.Scan(&org.ID, &org.Name, &org.RootOrgID)
		return org, err
	})
	if err != nil {
		return nil, errutil.DatabaseErr("List orgs where user is last admin").WithErr(err)
	}
	return orgs, nil
}
