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

// pamAccountRoleActions are the actions each PAM resource role grants, in CASL pack order (pam-resource-roles.ts).
var pamAccountRoleActions = map[string][]accountservice.Action{
	"admin": {"read-folder", "edit-folder", "delete-folder", accountservice.ActionReadAccounts, accountservice.ActionCreateAccounts,
		accountservice.ActionEditAccounts, accountservice.ActionDeleteAccounts, "launch-sessions", "view-sessions", "terminate-sessions",
		accountservice.ActionViewCredentials, "approve-requests", "revoke-grants", "manage-policies", accountservice.ActionManageRotation,
		accountservice.ActionManageMembers, "view-audit-logs"},
	"operator":  {"read-folder", accountservice.ActionReadAccounts, "launch-sessions", accountservice.ActionViewCredentials},
	"connector": {"read-folder", accountservice.ActionReadAccounts, "launch-sessions"},
	"auditor":   {"read-folder", accountservice.ActionReadAccounts, "view-sessions", "view-audit-logs"},
}

type pamAccountRoleGrant struct {
	Slug           string     `json:"slug"`
	CustomRoleSlug string     `json:"customRoleSlug"`
	IsTemporary    bool       `json:"isTemporary"`
	EndsAt         *time.Time `json:"endsAt"`
}

func (g pamAccountRoleGrant) activeAt(now time.Time) bool {
	return !g.IsTemporary || (g.EndsAt != nil && g.EndsAt.After(now))
}

type pamAccountMembershipRow struct {
	ID              uuid.UUID
	ActorUserID     *uuid.UUID
	ActorIdentityID *uuid.UUID
	ActorGroupID    *uuid.UUID
	ResourceID      string
	Roles           []pamAccountRoleGrant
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
	default:
		return "", false
	}
}

const pamAccountMembershipSelect = `SELECT m.id, m."actorUserId", m."actorIdentityId", m."actorGroupId", COALESCE(m."scopeResourceId", ''),
	COALESCE((SELECT json_agg(json_build_object('slug', mr.role, 'customRoleSlug', COALESCE(pr.slug, ''),
		'isTemporary', mr."isTemporary", 'endsAt', mr."temporaryAccessEndTime") ORDER BY mr."createdAt")
		FROM membership_roles mr LEFT JOIN roles pr ON pr.id = mr."customRoleId" WHERE mr."membershipId" = m.id), '[]')
	FROM memberships m WHERE m."isActive" AND `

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
		if err := rows.Scan(&m.ID, &m.ActorUserID, &m.ActorIdentityID, &m.ActorGroupID, &m.ResourceID, &roles); err != nil {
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

func pamAccountNotMember() error {
	return errutil.Forbidden("You are not a member of this pam-account.").WithName("PermissionDenied")
}

// load is getPamPermission for an account and its folder. notMember is the refusal for a caller that holds no
// role on either; the permission is then empty.
func (p pamAccountPermissions) load(ctx context.Context, actor *auth.Identity, projectID string, accountID uuid.UUID, folderID *uuid.UUID) (perm *accountservice.AccountPermission, isAdmin bool, notMember, err error) {
	held, ok := pamAccountHeldBy(actor)
	if !ok {
		return nil, false, nil, errutil.Forbidden("Actor type %s cannot access Privileged Access Manager", actor.Actor)
	}
	perm = &accountservice.AccountPermission{Rules: [][]string{}}
	if actor.AuthMode == auth.AuthModeOAuth {
		return perm, false, nil, nil
	}
	now := time.Now()
	args := pgx.NamedArgs{"orgId": actor.OrgID, "projectId": projectID, "actorId": actor.ActorID, "accountId": accountID.String()}

	project, err := p.memberships(ctx, `m.scope = 'project' AND m."scopeOrgId" = @orgId AND m."scopeProjectId" = @projectId AND `+held, args)
	if err != nil {
		return nil, false, nil, err
	}
	if len(project) == 0 {
		orgMember, err := p.memberships(ctx, `m.scope = 'organization' AND m."scopeOrgId" = @orgId AND `+held, args)
		if err != nil {
			return nil, false, nil, err
		}
		if len(orgMember) == 0 {
			return perm, false, errutil.Forbidden("You are not a member of this organization with ID %s. Please assign this %s to the organization with the appropriate permissions, then try again.",
				actor.OrgID, actor.Actor).WithName("PermissionDenied"), nil
		}
	}
	hasRole := false
	for _, m := range project {
		for _, r := range m.Roles {
			if r.activeAt(now) {
				isAdmin = isAdmin || r.Slug == "admin"
				hasRole = hasRole || r.Slug != "no-access"
			}
		}
	}

	resourceFilter := `(m."scopeResourceType" = 'pam-account' AND m."scopeResourceId" = @accountId)`
	if folderID != nil {
		args["folderId"] = folderID.String()
		resourceFilter = `(` + resourceFilter + ` OR (m."scopeResourceType" = 'pam-folder' AND m."scopeResourceId" = @folderId))`
	}
	resource, err := p.memberships(ctx, `m.scope = 'resource' AND m."scopeProjectId" = @projectId AND `+resourceFilter+` AND `+held+` ORDER BY m."createdAt"`, args)
	if err != nil {
		return nil, false, nil, err
	}
	if len(resource) == 0 && (!isAdmin || !hasRole) {
		return perm, isAdmin, pamAccountNotMember(), nil
	}
	for _, m := range resource {
		pm := accountservice.ResourceMembership{ID: m.ID, ActorUserID: m.ActorUserID, ActorIdentityID: m.ActorIdentityID,
			ActorGroupID: m.ActorGroupID, ResourceID: m.ResourceID, Roles: []accountservice.MembershipRole{}}
		for _, r := range m.Roles {
			role := accountservice.MembershipRole{Role: r.Slug}
			if r.CustomRoleSlug != "" {
				role.CustomRoleSlug = &r.CustomRoleSlug
			}
			pm.Roles = append(pm.Roles, role)
			if !r.activeAt(now) {
				continue
			}
			actions, known := pamAccountRoleActions[r.Slug]
			if !known {
				return nil, false, nil, errutil.NotFound("PAM role '%s' not found", r.Slug).WithName("PamRoleInvalid")
			}
			perm.Grant(actions)
		}
		perm.Memberships = append(perm.Memberships, pm)
	}
	return perm, isAdmin, nil, nil
}

func (p pamAccountPermissions) AccountPermission(ctx context.Context, actor *auth.Identity, projectID string, accountID uuid.UUID, folderID *uuid.UUID) (*accountservice.AccountPermission, error) {
	perm, _, notMember, err := p.load(ctx, actor, projectID, accountID, folderID)
	if err != nil {
		return nil, err
	}
	if notMember != nil {
		return nil, notMember
	}
	return perm, nil
}

// AssertAccountAccess checks action on an account together with its folder. A folder member with no account role,
// whose folder roles don't allow the action, gets the account non-member error.
func (p pamAccountPermissions) AssertAccountAccess(ctx context.Context, actor *auth.Identity, projectID string, accountID uuid.UUID, folderID *uuid.UUID, action accountservice.Action) error {
	perm, isAdmin, notMember, err := p.load(ctx, actor, projectID, accountID, folderID)
	if err != nil {
		return err
	}
	if notMember != nil {
		return notMember
	}
	if folderID != nil && !isAdmin && len(perm.Memberships) > 0 && !perm.Can(action) && !perm.HeldOn(accountID.String()) {
		return pamAccountNotMember()
	}
	return perm.Assert(action)
}
