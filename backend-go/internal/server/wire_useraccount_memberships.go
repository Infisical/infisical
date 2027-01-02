package server

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"

	useraccountservice "github.com/infisical/api/internal/domain/platform/useraccount/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// userAccountMemberships reads the membership rows the account routes show.
// TODO(port): access-control — replace with the memberships service once it is on the base branch.
type userAccountMemberships struct{ conn pgtx.Conn }

func (m userAccountMemberships) ListUserOrgs(ctx context.Context, userID string, from pgtx.ReadFrom) ([]useraccountservice.OrgRef, error) {
	rows, err := m.conn.Reader(from).Query(ctx, `
		SELECT o.id::text, o.name, o.slug FROM memberships m JOIN organizations o ON o.id = m."scopeOrgId"
		WHERE m."actorUserId" = @userId AND m.scope = 'organization' ORDER BY m."createdAt"`,
		pgx.NamedArgs{"userId": userID})
	if err != nil {
		return nil, errutil.DatabaseErr("List user org memberships").WithErr(err)
	}
	orgs, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (useraccountservice.OrgRef, error) {
		var org useraccountservice.OrgRef
		return org, row.Scan(&org.ID, &org.Name, &org.Slug)
	})
	if err != nil {
		return nil, errutil.DatabaseErr("List user org memberships").WithErr(err)
	}
	return orgs, nil
}

func (m userAccountMemberships) FindOrgMembershipsReaching(ctx context.Context, orgID, userID string) ([]useraccountservice.OrgMembership, error) {
	rows, err := m.conn.Reader(pgtx.Primary).Query(ctx, `
		SELECT m.id::text, m."actorGroupId" IS NOT NULL, m."projectFavorites" FROM memberships m
		WHERE m.scope = 'organization' AND m."scopeOrgId"::text = @orgId
		  AND (m.status = 'accepted' OR m.status IS NULL)
		  AND (m."actorUserId" = @userId
		       OR m."actorGroupId" IN (SELECT g."groupId" FROM user_group_membership g WHERE g."userId" = @userId))`,
		pgx.NamedArgs{"orgId": orgID, "userId": userID})
	if err != nil {
		return nil, errutil.DatabaseErr("Find org memberships reaching").WithErr(err)
	}
	memberships, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (useraccountservice.OrgMembership, error) {
		var membership useraccountservice.OrgMembership
		return membership, row.Scan(&membership.ID, &membership.ViaGroup, &membership.ProjectFavorites)
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Find org memberships reaching").WithErr(err)
	}
	return memberships, nil
}

func (m userAccountMemberships) FilterDirectProjectMemberships(ctx context.Context, orgID, userID string, projectIDs []string) ([]string, error) {
	if len(projectIDs) == 0 {
		return []string{}, nil
	}
	rows, err := m.conn.Reader(pgtx.Primary).Query(ctx, `
		SELECT DISTINCT m."scopeProjectId" FROM memberships m
		WHERE m.scope = 'project' AND m."scopeOrgId"::text = @orgId AND m."actorUserId" = @userId
		  AND m."scopeProjectId" = ANY(@projectIds)`,
		pgx.NamedArgs{"orgId": orgID, "userId": userID, "projectIds": projectIDs})
	if err != nil {
		return nil, errutil.DatabaseErr("Filter direct project memberships").WithErr(err)
	}
	held, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, errutil.DatabaseErr("Filter direct project memberships").WithErr(err)
	}
	isHeld := make(map[string]bool, len(held))
	for _, id := range held {
		isHeld[id] = true
	}
	kept := []string{}
	for _, id := range projectIDs {
		if isHeld[id] {
			kept = append(kept, id)
			delete(isHeld, id)
		}
	}
	return kept, nil
}

func (m userAccountMemberships) SaveProjectFavorites(ctx context.Context, membershipID string, projectIDs []string) error {
	if _, err := m.conn.Writer().Exec(ctx, `UPDATE memberships SET "projectFavorites" = @favorites WHERE id::text = @id`,
		pgx.NamedArgs{"id": membershipID, "favorites": projectIDs}); err != nil {
		return errutil.DatabaseErr("Save project favorites").WithErr(err)
	}
	return nil
}

func (m userAccountMemberships) FindUserGroupsInOrg(ctx context.Context, orgID, userID string) ([]useraccountservice.Group, error) {
	rows, err := m.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT g.id::text, g.name, g.slug, g."orgId"::text FROM user_group_membership ugm JOIN groups g ON g.id = ugm."groupId"
		WHERE ugm."userId" = @userId AND ugm."groupId" IN (
			SELECT m."actorGroupId" FROM memberships m
			WHERE m."scopeOrgId"::text = @orgId AND m.scope = 'organization' AND m."actorGroupId" IS NOT NULL)`,
		pgx.NamedArgs{"orgId": orgID, "userId": userID})
	if err != nil {
		return nil, errutil.DatabaseErr("Find user groups in org").WithErr(err)
	}
	groups, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (useraccountservice.Group, error) {
		var g useraccountservice.Group
		return g, row.Scan(&g.ID, &g.Name, &g.Slug, &g.OrgID)
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Find user groups in org").WithErr(err)
	}
	return groups, nil
}

// userAccountMemberRead asserts Member read in the actor's org, as getOrgPermission + assert does in TS.
type userAccountMemberRead struct{ org orgAuditLogRules }

func newUserAccountMemberRead(p *permission.Service) userAccountMemberRead {
	return userAccountMemberRead{org: orgAuditLogRules{permission: p}}
}

func (a userAccountMemberRead) AssertMemberRead(ctx context.Context, actor *auth.Identity) error {
	return a.org.assert(ctx, actor, "read", "member")
}

// TODO(port): organizations — replace with the organizations service once it is on the base branch.
type userAccountOrgNames struct{ conn pgtx.Conn }

func (o userAccountOrgNames) FindOrgName(ctx context.Context, orgID string) (string, bool, error) {
	var name string
	err := o.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT name FROM organizations WHERE id = @id`, pgx.NamedArgs{"id": orgID}).Scan(&name)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, errutil.DatabaseErr("Failed to find organization").WithErrf("userAccountOrgNames.FindOrgName(org=%s): %w", orgID, err)
	}
	return name, true, nil
}
