package server

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"

	accessmodels "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	accessservice "github.com/infisical/api/internal/domain/platform/accesscontrol/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/casl"
)

// certAppPermission builds an actor's permission on one Certificate Manager application, as the TS
// ApplicationPermissionService does: the built-in roles held on the application merged, the project-admin
// rules on top for a project admin, and the project-admin rules alone for a project admin with no role on it.
// TODO(port): pki-applications. Replace with the pkiapplication service's ApplicationPermission once merged.
type certAppPermission struct {
	w          *Wiring
	permission *permission.Service
}

const certAppResourceType = "certificate-application"

func certAppCan(subject string, actions ...string) casl.Rule {
	return casl.Rule{Action: actions, Subject: casl.StringList{subject}, ActionIsList: true}
}

var certAppCRUD = []string{"read", "create", "edit", "delete"}

var certAppRoleRules = map[string][]casl.Rule{
	"admin": {
		certAppCan("certificate-application", "read", "edit", "delete"),
		certAppCan("certificate-application-enrollment", "read", "edit", "reveal-acme-eab-secret", "rotate-acme-eab-secret", "generate-scep-challenge"),
		certAppCan("approval-policies", certAppCRUD...),
		certAppCan("certificates", "read", "list", "create", "edit", "delete", "read-private-key", "import"),
		certAppCan("certificate-inventory-views", certAppCRUD...),
		certAppCan("pki-syncs", "read", "list", "create", "edit", "delete", "sync-certificates", "import-certificates",
			"remove-certificates", "set-post-sync-command", "set-health-check-command", "set-target-host"),
		certAppCan("pki-alerts", certAppCRUD...),
		certAppCan("approval-requests", "read", "create"),
		certAppCan("approval-request-grants", "read", "revoke"),
		certAppCan("member", "read", "create", "edit", "delete", "grant-privileges", "assign-role"),
		certAppCan("certificate-profiles", "read", "issue-cert"),
	},
	"operator": {
		certAppCan("certificate-application", "read"),
		certAppCan("certificate-application-enrollment", "read", "generate-scep-challenge"),
		certAppCan("approval-policies", "read"),
		certAppCan("certificates", "read", "list", "create", "edit", "request-revocation", "request-deletion", "read-private-key", "import"),
		certAppCan("certificate-inventory-views", certAppCRUD...),
		certAppCan("pki-syncs", "read", "list", "sync-certificates"),
		certAppCan("pki-alerts", "read"),
		certAppCan("approval-requests", "read", "create"),
		certAppCan("approval-request-grants", "read"),
		certAppCan("certificate-profiles", "read", "issue-cert"),
	},
	"auditor": {
		certAppCan("certificate-application", "read"),
		certAppCan("certificate-application-enrollment", "read"),
		certAppCan("approval-policies", "read"),
		certAppCan("certificates", "read", "list"),
		certAppCan("certificate-inventory-views", "read"),
		certAppCan("pki-syncs", "read", "list"),
		certAppCan("pki-alerts", "read"),
		certAppCan("approval-requests", "read"),
		certAppCan("approval-request-grants", "read"),
		certAppCan("certificate-profiles", "read"),
	},
}

var certAppProjectAdminRules = []casl.Rule{
	certAppCan("certificate-application", "read", "manage-profiles"),
	certAppCan("member", "read", "create", "edit", "delete", "grant-privileges", "assign-role"),
	certAppCan("certificates", "read", "list"),
}

var certAppOAuthScopeRules = map[string][]casl.SubjectActions{
	"certificate-manager:read": {
		{Subject: "certificate-application", Actions: []string{"read"}},
		{Subject: "certificates", Actions: []string{"read"}},
		{Subject: "pki-syncs", Actions: []string{"read"}},
	},
	"certificate-manager:write": {
		{Subject: "certificate-application", Actions: []string{"edit", "delete"}},
		{Subject: "certificate-application-enrollment", Actions: []string{"edit"}},
		{Subject: "certificates", Actions: []string{"create", "edit", "delete", "request-revocation", "request-deletion", "read-private-key"}},
		{Subject: "certificate-profiles", Actions: []string{"issue-cert"}},
		{Subject: "pki-syncs", Actions: []string{"create", "delete", "set-target-host"}},
	},
}

func (p certAppPermission) grants(ctx context.Context, actor *auth.Identity, scope accessmodels.Scope) (accessmodels.ActorGrants, error) {
	holder := accessmodels.Actor{Kind: accessmodels.ActorKind(actor.Actor), ID: actor.ActorID}
	return Resolve[*accessservice.ActorGrants](p.w, ActorGrantsServiceName).Get(ctx, holder, scope)
}

// Ability is the actor's permission on the application, or a 403 when it holds nothing there.
func (p certAppPermission) Ability(ctx context.Context, actor *auth.Identity, projectID string, applicationID uuid.UUID) (*casl.Ability, error) {
	now := time.Now()
	isProjectAdmin, isProjectMember := false, false
	_, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeCertificateManager,
	})
	var refusal *errutil.Error
	switch {
	case errors.As(err, &refusal) && refusal.Name == "ProjectMembershipNotFound":
		orgGrants, err := p.grants(ctx, actor, accessmodels.OrgScope(actor.OrgID))
		if err != nil {
			return nil, err
		}
		if !orgGrants.HasMembership() {
			return nil, errutil.Forbidden("You are not a member of this organization with ID %s. Please assign this %s to the organization with the appropriate permissions, then try again.", actor.OrgID, actor.Actor)
		}
	case err != nil:
		return nil, err
	default:
		projectGrants, err := p.grants(ctx, actor, accessmodels.ProjectScope(actor.OrgID, projectID))
		if err != nil {
			return nil, err
		}
		isProjectAdmin = projectGrants.HasActiveRole("admin", now)
		isProjectMember = len(projectGrants.DistinctActiveRoleGrants([]string{"no-access"}, now)) > 0
	}

	appGrants, err := p.grants(ctx, actor, accessmodels.ResourceScope(actor.OrgID, projectID, certAppResourceType, applicationID.String()))
	if err != nil {
		return nil, err
	}
	var rules []casl.Rule
	switch {
	case appGrants.HasMembership():
		var sets [][]casl.Rule
		for _, grant := range appGrants.Active(now) {
			slug, builtIn := grant.BuiltInSlug()
			if !builtIn {
				return nil, errutil.BadRequest("Custom resource-level roles are not supported yet")
			}
			roleRules, ok := certAppRoleRules[slug]
			if !ok {
				return nil, errutil.NotFound("Application role '%s' not found", slug).WithName("ApplicationRoleInvalid")
			}
			sets = append(sets, roleRules)
		}
		rules = casl.MergeRules(sets...)
		if isProjectAdmin {
			rules = append(rules, certAppProjectAdminRules...)
		}
	case isProjectAdmin && isProjectMember:
		rules = append(rules, certAppProjectAdminRules...)
	default:
		return nil, errutil.Forbidden("You are not a member of this %s.", certAppResourceType)
	}
	if scopes, delegated := actor.DelegatedOAuthScopes(); delegated {
		var allowlist []casl.SubjectActions
		for _, scope := range scopes {
			allowlist = append(allowlist, certAppOAuthScopeRules[scope]...)
		}
		rules = casl.NarrowRules(rules, allowlist)
	}
	return casl.NewAbility(rules)
}
