package server

import (
	"context"
	"encoding/json"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	accountservice "github.com/infisical/api/internal/domain/pam/account/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
)

// pamAccountPermissions is assertAccountAccess from the PAM permission service: an actor's folder and account
// roles combined; a product admin holds nothing on a resource it has no role on.
// TODO(port): pam-core owns the PAM permission service (ProvidedPamPermission); replace these table queries
// with its AssertAccountAccess once it is on the base branch.
type pamAccountPermissions struct{ db pg.DB }

// pamAccountRoleActions are the actions each PAM resource role grants (pam-resource-roles.ts).
var pamAccountRoleActions = map[string][]accountservice.Action{
	"admin": {accountservice.ActionReadAccounts, accountservice.ActionCreateAccounts, accountservice.ActionEditAccounts,
		accountservice.ActionDeleteAccounts, accountservice.ActionViewCredentials, accountservice.ActionManageRotation},
	"operator":  {accountservice.ActionReadAccounts, accountservice.ActionViewCredentials},
	"connector": {accountservice.ActionReadAccounts},
	"auditor":   {accountservice.ActionReadAccounts},
}

type pamAccountRoleGrant struct {
	Slug        string     `json:"slug"`
	IsTemporary bool       `json:"isTemporary"`
	EndsAt      *time.Time `json:"endsAt"`
}

func (g pamAccountRoleGrant) activeAt(now time.Time) bool {
	return !g.IsTemporary || (g.EndsAt != nil && g.EndsAt.After(now))
}

type pamAccountMembershipRow struct {
	ResourceID string
	IsActive   bool
	Roles      []pamAccountRoleGrant
}

// pamAccountHeldBy matches memberships the actor holds directly or through one of its groups.
func pamAccountHeldBy(actor *auth.Identity) (string, bool) {
	switch actor.Actor {
	case auth.ActorTypeUser:
		return `(m."actorUserId" = @actorId OR m."actorGroupId" IN
			(SELECT gm."groupId" FROM user_group_membership gm WHERE gm."userId" = @actorId))`, true
	case auth.ActorTypeIdentity:
		return `(m."actorIdentityId" = @actorId OR m."actorGroupId" IN
			(SELECT gm."groupId" FROM identity_group_membership gm WHERE gm."identityId" = @actorId))`, true
	}
	return "", false
}

const pamAccountMembershipSelect = `SELECT COALESCE(m."scopeResourceId", ''), m."isActive",
	COALESCE((SELECT json_agg(json_build_object('slug', mr.role, 'isTemporary', mr."isTemporary",
		'endsAt', mr."temporaryAccessEndTime") ORDER BY mr."createdAt")
		FROM membership_roles mr WHERE mr."membershipId" = m.id), '[]')
	FROM memberships m WHERE `

func (p pamAccountPermissions) memberships(ctx context.Context, where string, args pgx.NamedArgs) ([]pamAccountMembershipRow, error) {
	rows, err := p.db.Replica().Query(ctx, pamAccountMembershipSelect+where, args)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load PAM memberships").WithErrf("pamAccountPermissions.memberships: %w", err)
	}
	defer rows.Close()
	var out []pamAccountMembershipRow
	for rows.Next() {
		var (
			m     pamAccountMembershipRow
			roles []byte
		)
		if err := rows.Scan(&m.ResourceID, &m.IsActive, &roles); err != nil {
			return nil, errutil.DatabaseErr("Failed to load PAM memberships").WithErrf("pamAccountPermissions.memberships: %w", err)
		}
		if err := json.Unmarshal(roles, &m.Roles); err != nil {
			return nil, errutil.DatabaseErr("Failed to load PAM memberships").WithErrf("pamAccountPermissions.memberships: %w", err)
		}
		out = append(out, m)
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("Failed to load PAM memberships").WithErrf("pamAccountPermissions.memberships: %w", err)
	}
	return out, nil
}

func pamAccountNotMember(label string) error {
	return errutil.Forbidden("You are not a member of this %s.", label).WithName("PermissionDenied")
}

func (p pamAccountPermissions) AssertAccountAccess(ctx context.Context, actor *auth.Identity, projectID string, accountID uuid.UUID, folderID *uuid.UUID, action accountservice.Action) error {
	held, ok := pamAccountHeldBy(actor)
	if !ok {
		return errutil.Forbidden("Actor type %s cannot access Privileged Access Manager", actor.Actor)
	}
	if actor.AuthMode == auth.AuthModeOAuth {
		return errutil.PermissionDenied(string(action), "pam-resource", []any{})
	}
	now := time.Now()
	args := pgx.NamedArgs{"orgId": actor.OrgID, "projectId": projectID, "actorId": actor.ActorID, "accountId": accountID.String()}

	project, err := p.memberships(ctx, `m.scope = 'project' AND m."scopeOrgId" = @orgId AND m."scopeProjectId" = @projectId
		AND m."isActive" AND `+held, args)
	if err != nil {
		return err
	}
	if len(project) == 0 {
		orgMember, err := p.memberships(ctx, `m.scope = 'organization' AND m."scopeOrgId" = @orgId AND m."isActive" AND `+held, args)
		if err != nil {
			return err
		}
		if len(orgMember) == 0 {
			return errutil.Forbidden("You are not a member of this organization with ID %s. Please assign this %s to the organization with the appropriate permissions, then try again.",
				actor.OrgID, actor.Actor).WithName("PermissionDenied")
		}
	}
	isAdmin, hasRole := false, false
	for _, m := range project {
		for _, r := range m.Roles {
			if !r.activeAt(now) {
				continue
			}
			isAdmin = isAdmin || r.Slug == "admin"
			hasRole = hasRole || r.Slug != "no-access"
		}
	}

	resourceFilter := `(m."scopeResourceType" = 'pam-account' AND m."scopeResourceId" = @accountId)`
	if folderID != nil {
		args["folderId"] = folderID.String()
		resourceFilter = `(` + resourceFilter + ` OR (m."scopeResourceType" = 'pam-folder' AND m."scopeResourceId" = @folderId))`
	}
	resource, err := p.memberships(ctx, `m.scope = 'resource' AND m."scopeProjectId" = @projectId AND m."isActive"
		AND `+resourceFilter+` AND `+held+` ORDER BY m."createdAt"`, args)
	if err != nil {
		return err
	}
	if len(resource) == 0 && !(isAdmin && hasRole) {
		return pamAccountNotMember("pam-account")
	}

	can, onAccount := false, false
	for _, m := range resource {
		onAccount = onAccount || m.ResourceID == accountID.String()
		for _, r := range m.Roles {
			if !r.activeAt(now) {
				continue
			}
			actions, known := pamAccountRoleActions[r.Slug]
			if !known {
				return errutil.NotFound("PAM role '%s' not found", r.Slug).WithName("PamRoleInvalid")
			}
			for _, a := range actions {
				can = can || a == action
			}
		}
	}
	if can {
		return nil
	}
	if folderID != nil && !isAdmin && len(resource) > 0 && !onAccount {
		return pamAccountNotMember("pam-account")
	}
	return errutil.PermissionDenied(string(action), "pam-resource", []any{})
}
