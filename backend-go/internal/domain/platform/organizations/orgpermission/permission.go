package orgpermission

import (
	"time"

	accesscontrol "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/platform/permission/casl"
)

const (
	oauthScopeSecretsWrite            = "secrets:write"
	oauthScopeCertificateManagerWrite = "certificate-manager:write"
)

// oauthScopeRules is what each delegated OAuth scope lets a token keep of its user's org permission.
// A scope that is not listed keeps nothing.
var oauthScopeRules = map[string][]casl.SubjectActions{
	// Creating a project takes either of the first two, depending on how the user's org role was written.
	// A dynamic secret for a private database is checked against the gateway subjects.
	oauthScopeSecretsWrite: {
		{Subject: SubjectWorkspace, Actions: []string{OrgActionCreate}},
		{Subject: SubjectProject, Actions: []string{ProjectActionCreate}},
		{Subject: SubjectGateway, Actions: []string{GatewayActionAttachGateways}},
		{Subject: SubjectGatewayPool, Actions: []string{GatewayPoolActionAttachGatewayPools}},
	},
	oauthScopeCertificateManagerWrite: {
		{Subject: SubjectAppConnections, Actions: []string{AppConnectionActionConnect}},
	},
}

// Permission is what an actor may do at an organization.
type Permission struct {
	*casl.ActorPermission
	grants      accesscontrol.ActorGrants
	isDelegated bool
	now         time.Time
}

// FromGrants builds the permission from the roles and privileges the actor holds. oauthScopes is set
// for a delegated OAuth token, which keeps only what its scopes allow; everything else comes from the
// full roles.
func FromGrants(grants accesscontrol.ActorGrants, oauthScopes []string, delegated, usesNewPrivilegeSystem bool, now time.Time) (*Permission, error) {
	rules, err := roleRules(grants, now)
	if err != nil {
		return nil, err
	}
	if delegated {
		var allowlist []casl.SubjectActions
		for _, scope := range oauthScopes {
			allowlist = append(allowlist, oauthScopeRules[scope]...)
		}
		rules = casl.NarrowRules(rules, allowlist)
	}
	ability, err := casl.NewAbility(rules)
	if err != nil {
		return nil, err
	}
	return &Permission{
		ActorPermission: casl.NewActorPermission(ability, usesNewPrivilegeSystem),
		grants:          grants,
		isDelegated:     delegated,
		now:             now,
	}, nil
}

func roleRules(grants accesscontrol.ActorGrants, now time.Time) ([]casl.Rule, error) {
	var sets [][]casl.Rule
	for _, grant := range grants.Active(now) {
		rules, err := RulesFor(grant)
		if err != nil {
			return nil, err
		}
		sets = append(sets, rules)
	}
	return casl.MergeRules(sets...), nil
}

// GrantsSsoBypass reports whether the roles let their holder sign in around the org's SSO enforcement.
func GrantsSsoBypass(grants accesscontrol.ActorGrants, now time.Time) (bool, error) {
	rules, err := roleRules(grants, now)
	if err != nil {
		return false, err
	}
	ability, err := casl.NewAbility(rules)
	if err != nil {
		return false, err
	}
	return ability.Can(SsoActionBypassSsoEnforcement, SubjectSso, nil), nil
}

// ForGrant is the permission of a single role or privilege. identity, when set, fills the
// `{{identity.*}}` templates of stored rules.
func ForGrant(grant accesscontrol.Grant, identity *casl.TemplateIdentity) (*casl.Ability, error) {
	rules, err := RulesFor(grant)
	if err != nil {
		return nil, err
	}
	if identity != nil {
		if rules, err = casl.InterpolateStored(rules, *identity); err != nil {
			return nil, err
		}
	}
	return casl.NewAbility(rules)
}

// Memberships are the membership rows the permission was built from.
func (p *Permission) Memberships() []accesscontrol.HeldMembership { return p.grants.Memberships() }

// HasRole matches a custom role's slug or a built-in slug. A delegated token holds no roles.
func (p *Permission) HasRole(slug string) bool {
	return !p.isDelegated && p.grants.HasActiveRole(slug, p.now)
}

// HasBuiltInRole never matches a custom role with the same slug.
func (p *Permission) HasBuiltInRole(slug string) bool {
	return !p.isDelegated && p.grants.HasActiveBuiltInRole(slug, p.now)
}
