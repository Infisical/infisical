package apiauth

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"time"

	"github.com/google/uuid"
	"github.com/infisical/gocasl"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
)

// This file ports inject-actor-context.ts: the checks every authenticated
// request passes before its route's own auth requirement is looked at. A
// user session must carry a sign-in method, must satisfy the organization's
// sign-in policy, and neither the caller nor the organization may be on the
// Infisical Cloud blocklist.

// ActorChecks are the per-route switches of those checks (route config
// skipCurrentOrgSsoCheck and skipOrgBlocklistCheck).
type ActorChecks struct {
	// SkipOrgSsoCheck lets a session the organization's sign-in policy refuses through: selecting
	// another organization must stay possible from such a session.
	SkipOrgSsoCheck bool
	// SkipOrgBlocklistCheck leaves the organization out of the blocklist check; the user is still checked.
	SkipOrgBlocklistCheck bool
}

// OrgPolicyStore reads what the sign-in policy check needs.
type OrgPolicyStore interface {
	// FindSsoPolicy returns the sign-in policy of orgID's root organization, or (nil, nil) when orgID does not exist.
	FindSsoPolicy(ctx context.Context, orgID uuid.UUID) (*auth.SsoPolicy, error)
	// CanBypassSso reports whether the user's roles in the root organization grant the SSO bypass.
	CanBypassSso(ctx context.Context, userID, rootOrgID uuid.UUID) (bool, error)
}

// BlockScope says whether a blocklist entry matched the user or the organization.
type BlockScope string

const (
	BlockScopeUser         BlockScope = "user"
	BlockScopeOrganization BlockScope = "organization"
)

// BlockMatch is a blocklist entry that applies to the request.
type BlockMatch struct {
	Scope   BlockScope
	Message string
}

// Blocklist is Infisical Cloud's blocklist. userID and email are empty for a caller that is not a user.
type Blocklist interface {
	FindBlock(orgIDs []string, userID, email string) *BlockMatch
}

// SetOrgPolicyStore replaces the store the sign-in policy is read from.
func (a *ApiAuthenticator) SetOrgPolicyStore(store OrgPolicyStore) { a.orgPolicies = store }

// SetBlocklist installs the Infisical Cloud blocklist. Without one nothing is blocked.
func (a *ApiAuthenticator) SetBlocklist(blocklist Blocklist) { a.blocklist = blocklist }

// checkActor runs the checks in the order inject-actor-context.ts does.
func (a *ApiAuthenticator) checkActor(ctx context.Context, identity *auth.Identity, checks ActorChecks) error {
	isUser := identity.Actor == auth.ActorTypeUser
	hasOrg := identity.OrgID != uuid.Nil

	// Can't hold a user token minted without a sign-in method to the organization's sign-in policy.
	if isUser && identity.AuthMethod == "" && hasOrg {
		return errutil.Unauthorized(defaultAccessDeniedMessage).WithName("No auth method defined")
	}

	if isUser && hasOrg && !checks.SkipOrgSsoCheck && a.orgPolicies != nil {
		refusal, err := a.findSsoRefusal(ctx, identity)
		if err != nil {
			return err
		}
		// A session the sign-in policy no longer allows is treated like an expired one.
		if refusal != nil {
			return errutil.Unauthorized("%s", refusal.Message).WithName(refusal.Name)
		}
	}

	if a.blocklist == nil {
		return nil
	}
	// Runs for organization-less user sessions too, so a blocked user is refused right after signing in.
	var orgIDs []string
	if hasOrg && !checks.SkipOrgBlocklistCheck {
		orgIDs = []string{identity.OrgID.String(), identity.RootOrgID.String()}
	}
	userID, email := "", ""
	if isUser {
		userID, email = identity.ActorID.String(), identity.Email
	}
	if block := a.blocklist.FindBlock(orgIDs, userID, email); block != nil {
		name := "OrganizationBlocked"
		if block.Scope == BlockScopeUser {
			name = "AccountBlocked"
		}
		return errutil.Forbidden("%s", block.Message).WithName(name)
	}
	return nil
}

// findSsoRefusal applies the bypass: it is only looked up on a refusal and
// never cached, so revoking it takes effect on the next request.
func (a *ApiAuthenticator) findSsoRefusal(ctx context.Context, identity *auth.Identity) (*auth.SsoRefusal, error) {
	policy, err := a.orgPolicies.FindSsoPolicy(ctx, identity.OrgID)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load organization sign-in policy").WithErrf("findSsoRefusal(orgId=%s): %w", identity.OrgID, err)
	}
	if policy == nil {
		return nil, nil
	}
	refusal := policy.RefusalFor(identity.AuthMethod, identity.SessionRootOrgID)
	if refusal == nil || !policy.AllowsBypass {
		return refusal, nil
	}
	canBypass, err := a.orgPolicies.CanBypassSso(ctx, identity.ActorID, policy.RootOrgID)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load organization roles").WithErrf("findSsoRefusal(userId=%s, rootOrgId=%s): %w", identity.ActorID, policy.RootOrgID, err)
	}
	if canBypass {
		return nil, nil
	}
	return refusal, nil
}

// TODO(port): organizations owns the organization store and the org permission
// set; until it is on the base branch the two reads query the tables directly.
type postgresOrgPolicyStore struct {
	db pg.DB
}

// NewPostgresOrgPolicyStore reads sign-in policies and role grants from Postgres.
func NewPostgresOrgPolicyStore(db pg.DB) OrgPolicyStore { return &postgresOrgPolicyStore{db: db} }

func (s *postgresOrgPolicyStore) FindSsoPolicy(ctx context.Context, orgID uuid.UUID) (*auth.SsoPolicy, error) {
	// The policy decides whether the session is let in, so it is read from the primary:
	// turning enforcement on must not lag behind a replica.
	row := s.db.Primary().QueryRow(ctx, `
		SELECT COALESCE(org."rootOrgId", org.id),
		       COALESCE(root."authEnforced", false),
		       COALESCE(root."googleSsoAuthEnforced", false),
		       COALESCE(root."bypassOrgAuthEnabled", false)
		FROM organizations org
		LEFT JOIN organizations root ON root.id = COALESCE(org."rootOrgId", org.id)
		WHERE org.id = @orgID`, pgx.NamedArgs{"orgID": orgID})
	var policy auth.SsoPolicy
	err := row.Scan(&policy.RootOrgID, &policy.AuthEnforced, &policy.GoogleSsoAuthEnforced, &policy.AllowsBypass)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &policy, nil
}

func (s *postgresOrgPolicyStore) CanBypassSso(ctx context.Context, userID, rootOrgID uuid.UUID) (bool, error) {
	rows, err := s.db.Primary().Query(ctx, `
		SELECT role.role, role."isTemporary", role."temporaryAccessEndTime", custom.permissions::text
		FROM memberships membership
		INNER JOIN membership_roles role ON role."membershipId" = membership.id
		LEFT JOIN roles custom ON custom.id = role."customRoleId"
		WHERE membership.scope = 'organization'
		  AND membership."scopeOrgId" = @rootOrgID
		  AND (
		    membership."actorUserId" = @userID
		    OR membership."actorGroupId" IN (SELECT "groupId" FROM user_group_membership WHERE "userId" = @userID)
		  )
		ORDER BY membership.id, role.id`, pgx.NamedArgs{"rootOrgID": rootOrgID, "userID": userID})
	if err != nil {
		return false, err
	}
	grants, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (orgRoleGrant, error) {
		var grant orgRoleGrant
		var isTemporary *bool
		err := row.Scan(&grant.Role, &isTemporary, &grant.TemporaryAccessEndTime, &grant.CustomPermissions)
		grant.IsTemporary = isTemporary != nil && *isTemporary
		return grant, err
	})
	if err != nil {
		return false, err
	}
	return grantsSsoBypass(grants, time.Now()), nil
}

// orgRoleGrant is one role a user holds in an organization, directly or through a group.
type orgRoleGrant struct {
	Role                   string
	IsTemporary            bool
	TemporaryAccessEndTime *time.Time
	// CustomPermissions are a custom role's packed CASL rules.
	CustomPermissions *string
}

func (g orgRoleGrant) isActive(now time.Time) bool {
	return !g.IsTemporary || (g.TemporaryAccessEndTime != nil && now.Before(*g.TemporaryAccessEndTime))
}

const (
	orgRoleAdmin                  = "admin"
	orgActionBypassSsoEnforcement = "bypass-sso-enforcement"
	orgSubjectSso                 = "sso"
)

// grantsSsoBypass reports whether the active roles allow
// "bypass-sso-enforcement" on "sso" (OrgPermission.grantsSsoBypass). Of the
// built-in roles only admin does.
func grantsSsoBypass(grants []orgRoleGrant, now time.Time) bool {
	allowed := false
	for _, grant := range grants {
		if !grant.isActive(now) {
			continue
		}
		if grant.CustomPermissions == nil {
			if grant.Role == orgRoleAdmin {
				allowed = true
			}
			continue
		}
		var packed []gocasl.PackedRule
		if err := json.Unmarshal([]byte(*grant.CustomPermissions), &packed); err != nil {
			// A custom role that cannot be read grants nothing.
			continue
		}
		// CASL lets the last rule that applies decide. Asked about the subject type rather than an
		// object, a rule with conditions applies unless it is a "cannot" rule.
		for _, rule := range gocasl.UnpackRules(packed) {
			if !ruleCovers(rule.Action, orgActionBypassSsoEnforcement, "manage") || !ruleCovers(rule.Subject, orgSubjectSso, "all") {
				continue
			}
			if rule.Inverted && len(rule.Conditions) > 0 {
				continue
			}
			allowed = !rule.Inverted
		}
	}
	return allowed
}

func ruleCovers(values []string, exact, wildcard string) bool {
	return slices.Contains(values, exact) || slices.Contains(values, wildcard)
}
