package server

import (
	"context"
	"time"

	"github.com/google/uuid"
	"github.com/infisical/gocasl"

	accessmodels "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	accessservice "github.com/infisical/api/internal/domain/platform/accesscontrol/service"
	accessstore "github.com/infisical/api/internal/domain/platform/accesscontrol/store"
	eventmodels "github.com/infisical/api/internal/domain/platform/events/models"
	eventservice "github.com/infisical/api/internal/domain/platform/events/service"
	grouphandler "github.com/infisical/api/internal/domain/platform/group/handler"
	groupmodels "github.com/infisical/api/internal/domain/platform/group/models"
	groupservice "github.com/infisical/api/internal/domain/platform/group/service"
	groupstore "github.com/infisical/api/internal/domain/platform/group/store"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	telemetrymodels "github.com/infisical/api/internal/domain/platform/telemetry/models"
	telemetryservice "github.com/infisical/api/internal/domain/platform/telemetry/service"
	"github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const orgSubjectGroups = "groups"

// groupOrgPermission checks the Groups subject against the actor's organization grants.
// TODO(port): organizations — replace with the organization permission service once it is ported.
type groupOrgPermission struct{ permission *permission.Service }

func (p groupOrgPermission) AssertGroups(ctx context.Context, actor *auth.Identity, action groupservice.Action) error {
	return orgAuditLogRules(p).assert(ctx, actor, string(action), orgSubjectGroups)
}

func init() {
	var handler *grouphandler.Handler
	RegisterDomain(Domain{
		Name: "platform/group",
		Build: func(ctx context.Context, w *Wiring) error {
			conn := pgtx.PoolConn(w.Infra.DB)
			runner := pgtx.NewRunner(w.Infra.DB, makeGroupMemberStores)
			members := accessservice.NewGroupMembers(accessservice.GroupMembersDeps{
				GroupMembers: accessstore.NewGroupMembersPostgres(conn),
				Runner:       runner,
				Events:       groupAccessEvents{w},
			})
			svc := groupservice.New(ctx, w.Logger, &groupservice.Deps{
				Store:             groupstore.NewPostgres(conn),
				OrgPermission:     groupOrgPermission{w.Services.Platform.Permission},
				ProjectPermission: groupProjectPermission{w.Services.Platform.Permission},
				IdentityWrite: groupservice.IdentityWriteDeps{
					Permission: groupIdentityPermission{w: w, permission: w.Services.Platform.Permission, conn: conn},
					Members:    groupIdentityMembers{runner: runner, members: members},
					Effects:    groupIdentityEffects{w},
				},
			})
			Provide(w, "platform/group", svc)
			handler = grouphandler.New(svc)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/groups", handler.Register)
			w.Router.Route("/api/v1/organization", handler.RegisterOrganization)
			w.Router.Route("/api/v1/projects", handler.RegisterProjects)
			w.Router.Route("/api/v2/workspace", handler.RegisterDeprecatedProjects)
		},
	})
}

func makeGroupMemberStores(conn pgtx.Conn) accessservice.GroupMemberStores {
	return accessservice.GroupMemberStores{
		GroupMembers: accessstore.NewGroupMembersPostgres(conn),
		Memberships:  accessstore.NewMembershipsPostgres(conn),
		Locks:        accessstore.NewLocksPostgres(conn),
	}
}

type groupAccessEvents struct{ w *Wiring }

func (e groupAccessEvents) Emit(ctx context.Context, tx *pgtx.Tx, events []accessservice.Event) error {
	inputs := make([]eventmodels.Input, 0, len(events))
	for _, event := range events {
		inputs = append(inputs, eventmodels.Input{ID: event.ID, Type: event.Type, Data: event.Data})
	}
	// TODO(port): memberships-groups — register the legacy project key consumer for user additions.
	return Resolve[*eventservice.Service](e.w, ProvidedEvents).EmitIn(ctx, tx, inputs)
}

type groupIdentityMembers struct {
	runner  pgtx.Runner[accessservice.GroupMemberStores]
	members *accessservice.GroupMembers
}

func (m groupIdentityMembers) AddIdentity(ctx context.Context, group *groupmodels.OrgGroup, rootOrgID, identityID uuid.UUID) (added bool, err error) {
	ref := accessmodels.GroupRef{ID: group.ID, OrgID: group.OwnerOrgID, RootOrgID: rootOrgID}
	member := accessservice.GroupMemberToAdd{Actor: accessmodels.Actor{Kind: accessmodels.ActorIdentity, ID: identityID}}
	err = m.runner.Run(ctx, func(ctx context.Context, _ accessservice.GroupMemberStores, tx *pgtx.Tx) error {
		inserted, err := m.members.Within(tx).AddMembers(ctx, ref, []accessservice.GroupMemberToAdd{member})
		added = len(inserted) > 0
		return err
	})
	return added, err
}

type groupIdentityEffects struct{ w *Wiring }

func (e groupIdentityEffects) EmitIdentityUsage(ctx context.Context, orgID uuid.UUID) {
	meter := Resolve[*licenseservice.Metering](e.w, licenseMeteringName)
	meter.Emit(ctx, orgID.String(), licensemodels.MeterSecretIdentities)
	meter.Emit(ctx, orgID.String(), licensemodels.MeterPamIdentities)
}

func (e groupIdentityEffects) BumpRevocationVersion(ctx context.Context, identityID uuid.UUID) error {
	// TODO(port): machine-identities — use the access-token service's revocation cache.
	const versionTTL = 7 * 24 * time.Hour
	_, err := e.w.Infra.KeyStore.IncrementSeededWithExpiry(ctx, keystore.PrefixIdentityRevocationVersion(identityID.String()), time.Now().UnixMilli(), versionTTL)
	return err
}

func (e groupIdentityEffects) RecordIdentityAdded(ctx context.Context, actor *auth.Identity, group *groupmodels.OrgGroup, identityID uuid.UUID) {
	groupKey, memberKey := group.ID.String(), identityID.String()
	event := auditlog.Event{Type: auditlog.EventTypeAddIdentityToGroup, Metadata: auditlog.AddIdentityToGroupEventMetadata{
		GroupID: groupKey, GroupName: group.Name, IdentityID: memberKey,
	}}
	e.w.Services.Platform.AuditLog.Record(ctx, actor, &auditlog.RecordInput{Event: event})
	Resolve[*telemetryservice.Service](e.w, telemetryServiceName).Record(ctx, telemetryservice.Event{
		Name: telemetrymodels.EventGroupMemberAdded, DistinctID: telemetryservice.DistinctID(actor), OrganizationID: actor.OrgID.String(),
		Properties: map[string]any{"groupId": groupKey, "memberType": "identity"},
	})
}

// TODO(port): organizations — use the organization's actor and role permissions.
type groupIdentityPermission struct {
	w          *Wiring
	permission *permission.Service
	conn       pgtx.Conn
}

func (p groupIdentityPermission) AssertGroupEdit(ctx context.Context, actor *auth.Identity) error {
	ability, err := p.actorAbility(ctx, actor)
	if err != nil {
		return err
	}
	return ability.Assert("edit", orgSubjectGroups, nil)
}

func (p groupIdentityPermission) actorAbility(ctx context.Context, actor *auth.Identity) (*casl.Ability, error) {
	grants, member, err := p.permission.ListOrgGrants(ctx, actor.Actor, actor.ActorID, actor.OrgID)
	if err != nil {
		return nil, err
	}
	if !member {
		return nil, errutil.Forbidden("You are not a member of this organization with ID %s. Please assign this %s to the organization with the appropriate permissions, then try again.", actor.OrgID, actor.Actor).WithName(casl.PermissionDeniedErrorName)
	}
	ruleSets := make([][]casl.Rule, 0, len(grants))
	for _, grant := range grants {
		if grant.Role == accessmodels.CustomSlug && grant.Permissions != nil {
			rules, err := casl.UnpackRules([]byte(*grant.Permissions))
			if err != nil {
				return nil, err
			}
			ruleSets = append(ruleSets, rules)
		} else {
			ruleSets = append(ruleSets, groupOrgBuiltInRules(grant.Role))
		}
	}
	return casl.NewAbility(casl.MergeRules(ruleSets...))
}

func (p groupIdentityPermission) AssertCanAddIdentity(ctx context.Context, actor *auth.Identity, roles []string) error {
	ability, err := p.actorAbility(ctx, actor)
	if err != nil {
		return err
	}
	var newSystem bool
	// Read the privilege flag from the primary, where the org's latest upgrade is visible.
	if err := p.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT "shouldUseNewPrivilegeSystem" FROM organizations WHERE id = $1`, actor.OrgID).Scan(&newSystem); err != nil {
		return errutil.DatabaseErr("getting organization privilege system").WithErr(err)
	}
	held := make([]casl.RolePermission, 0, len(roles))
	for _, slug := range roles {
		rules := groupOrgBuiltInRules(slug)
		if slug != "admin" && slug != "member" && slug != "no-access" && slug != accessmodels.CustomSlug {
			role, err := Resolve[*accessservice.Roles](p.w, RolesServiceName).FindBySlug(ctx, accessmodels.OrgRoles(actor.OrgID), slug)
			if err != nil {
				return err
			}
			if role == nil {
				continue
			}
			rules, err = role.Rules()
			if err != nil {
				return err
			}
		}
		target, err := casl.NewAbility(rules)
		if err != nil {
			return err
		}
		held = append(held, casl.RolePermission{Permission: target})
	}
	return casl.NewActorPermission(ability, newSystem).AssertOutranks(casl.BoundsCheck{
		Actions: []string{"add-identities"}, Subject: orgSubjectGroups, Message: "Failed to add identity to more privileged group",
	}, held)
}

func groupOrgBuiltInRules(slug string) []casl.Rule {
	switch slug {
	case "admin":
		return []casl.Rule{
			{Subject: casl.StringList{"workspace"}, Action: casl.StringList{"create"}},
			{Subject: casl.StringList{"project"}, Action: casl.StringList{"create", "request-access"}},
			{Subject: casl.StringList{"sub-organization"}, Action: casl.StringList{"create", "edit", "delete", "direct-access", "link-group", "link-identity"}},
			{Subject: casl.StringList{"role"}, Action: casl.StringList{"read", "create", "edit", "delete"}},
			{Subject: casl.StringList{"member"}, Action: casl.StringList{"read", "create", "edit", "delete", "grant-privileges"}},
			{Subject: casl.StringList{"secret-scanning"}, Action: casl.StringList{"read", "create", "edit", "delete"}},
			{Subject: casl.StringList{"settings"}, Action: casl.StringList{"read", "create", "edit", "delete"}},
			{Subject: casl.StringList{"incident-contact"}, Action: casl.StringList{"read", "create", "edit", "delete"}},
			{Subject: casl.StringList{"sso"}, Action: casl.StringList{"read", "create", "edit", "delete", "bypass-sso-enforcement"}},
			{Subject: casl.StringList{"scim"}, Action: casl.StringList{"read", "create", "edit", "delete"}},
			{Subject: casl.StringList{"github-org-sync"}, Action: casl.StringList{"read", "create", "edit", "delete"}},
			{Subject: casl.StringList{"github-org-sync-manual"}, Action: casl.StringList{"read", "create", "edit", "delete"}},
			{Subject: casl.StringList{"ldap"}, Action: casl.StringList{"read", "create", "edit", "delete"}},
			{Subject: casl.StringList{"groups"}, Action: casl.StringList{"read", "create", "edit", "delete", "grant-privileges", "add-identities", "add-members", "remove-members", "remove-identities"}},
			{Subject: casl.StringList{"billing"}, Action: casl.StringList{"read", "manage-billing"}},
			{Subject: casl.StringList{"identity"}, Action: casl.StringList{"read", "create", "edit", "delete", "grant-privileges", "revoke-auth", "edit-auth", "create-token", "get-token", "delete-token"}},
			{Subject: casl.StringList{"kms"}, Action: casl.StringList{"read", "create", "edit", "delete"}},
			{Subject: casl.StringList{"audit-logs"}, Action: casl.StringList{"read", "edit"}},
			{Subject: casl.StringList{"audit-log-streams"}, Action: casl.StringList{"read", "edit"}},
			{Subject: casl.StringList{"project-templates"}, Action: casl.StringList{"read", "create", "edit", "delete"}},
			{Subject: casl.StringList{"app-connections"}, Action: casl.StringList{"read", "create", "edit", "delete", "connect", "rotate-credentials"}},
			{Subject: casl.StringList{"gateway"}, Action: casl.StringList{"list-gateways", "create-gateways", "edit-gateways", "delete-gateways", "attach-gateways", "revoke-gateway-access"}},
			{Subject: casl.StringList{"gateway-pool"}, Action: casl.StringList{"list-gateway-pools", "create-gateway-pools", "edit-gateway-pools", "delete-gateway-pools", "attach-gateway-pools"}},
			{Subject: casl.StringList{"relay"}, Action: casl.StringList{"list-relays", "create-relays", "edit-relays", "delete-relays", "revoke-relay-access"}},
			{Subject: casl.StringList{"kmip-server"}, Action: casl.StringList{"list-kmip-servers", "create-kmip-servers", "edit-kmip-servers", "delete-kmip-servers", "revoke-kmip-server-access"}},
			{Subject: casl.StringList{"organization-admin-console"}, Action: casl.StringList{"access-all-projects"}},
			{Subject: casl.StringList{"kmip"}, Action: casl.StringList{"proxy"}},
			{Subject: casl.StringList{"machine-identity-auth-template"}, Action: casl.StringList{"list-templates", "edit-templates", "create-templates", "delete-templates", "unlink-templates", "attach-templates"}},
			{Subject: casl.StringList{"secret-share"}, Action: casl.StringList{"manage-settings"}},
			{Subject: casl.StringList{"email-domains"}, Action: casl.StringList{"read", "create", "verify-domain", "delete"}},
			{Subject: casl.StringList{"honey-tokens"}, Action: casl.StringList{"setup"}},
			{Subject: casl.StringList{"certificate-manager"}, Action: casl.StringList{"read", "manage-instance", "manage-settings"}},
			{Subject: casl.StringList{"oauth-clients"}, Action: casl.StringList{"read", "create", "edit", "delete"}},
			{Subject: casl.StringList{"secrets-management-insights"}, Action: casl.StringList{"read", "generate-report", "delete-report", "search-all-secret-values"}},
		}
	case "member":
		return []casl.Rule{
			{Subject: casl.StringList{"workspace"}, Action: casl.StringList{"create"}},
			{Subject: casl.StringList{"project"}, Action: casl.StringList{"create", "request-access"}},
			{Subject: casl.StringList{"member"}, Action: casl.StringList{"read"}},
			{Subject: casl.StringList{"groups"}, Action: casl.StringList{"read"}},
			{Subject: casl.StringList{"role"}, Action: casl.StringList{"read"}},
			{Subject: casl.StringList{"settings"}, Action: casl.StringList{"read"}},
			{Subject: casl.StringList{"billing"}, Action: casl.StringList{"read"}},
			{Subject: casl.StringList{"incident-contact"}, Action: casl.StringList{"read"}},
			{Subject: casl.StringList{"secret-scanning"}, Action: casl.StringList{"read", "create", "edit", "delete"}},
			{Subject: casl.StringList{"identity"}, Action: casl.StringList{"read", "create", "edit", "delete"}},
			{Subject: casl.StringList{"audit-logs"}, Action: casl.StringList{"read"}},
			{Subject: casl.StringList{"audit-log-streams"}, Action: casl.StringList{"read"}},
			{Subject: casl.StringList{"app-connections"}, Action: casl.StringList{"connect"}},
			{Subject: casl.StringList{"gateway"}, Action: casl.StringList{"list-gateways", "create-gateways", "attach-gateways"}},
			{Subject: casl.StringList{"gateway-pool"}, Action: casl.StringList{"list-gateway-pools", "attach-gateway-pools"}},
			{Subject: casl.StringList{"relay"}, Action: casl.StringList{"list-relays", "create-relays", "edit-relays"}},
			{Subject: casl.StringList{"machine-identity-auth-template"}, Action: casl.StringList{"list-templates", "unlink-templates", "attach-templates"}},
			{Subject: casl.StringList{"certificate-manager"}, Action: casl.StringList{"read"}},
		}
	default:
		return nil
	}
}

type groupProjectPermission struct{ permission *permission.Service }

func (p groupProjectPermission) AssertGroups(ctx context.Context, actor *auth.Identity, projectID string, action groupservice.Action) error {
	result, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeAny,
	})
	if err != nil {
		return err
	}
	actions := map[groupservice.Action]gocasl.ActionFor[project.GroupSubject]{
		groupservice.ActionRead: project.GroupActionRead,
	}
	if !gocasl.Can(result.Permission.Ability, actions[action], project.GroupSubject{}) {
		return errutil.Forbidden("You are not allowed to %s on %s", action, project.SubGroups).WithName("PermissionDenied")
	}
	return nil
}
