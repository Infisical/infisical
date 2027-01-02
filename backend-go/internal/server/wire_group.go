package server

import (
	"context"
	"slices"
	"strings"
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
			orgPermission := groupIdentityPermission{w: w, permission: w.Services.Platform.Permission, conn: conn}
			effects := groupIdentityEffects{w}
			svc := groupservice.New(ctx, w.Logger, &groupservice.Deps{
				Store:             groupstore.NewPostgres(conn),
				OrgPermission:     groupOrgPermission{w.Services.Platform.Permission},
				ProjectPermission: groupProjectPermission{w.Services.Platform.Permission},
				IdentityWrite: groupservice.IdentityWriteDeps{
					Permission: orgPermission,
					Members:    groupIdentityMembers{runner: runner, members: members},
					Effects:    effects,
				},
				GroupDelete: groupservice.GroupDeleteDeps{
					Permission: orgPermission, Plan: groupDeletePlan{w}, Effects: effects,
					Tx: pgtx.NewRunner(w.Infra.DB, groupstore.NewPostgres), Cleanup: groupDeleteCleanup{},
				},
				ProjectWrite: groupservice.ProjectWriteDeps{
					Permission: groupProjectWritePermission{w}, Policy: groupDeletePlan{w},
					Effects: groupProjectWriteEffects{w, groupstore.NewProjectCleanup(conn), pgtx.NewRunner(w.Infra.DB, groupstore.NewProjectCleanup)},
					Tx:      pgtx.NewRunner(w.Infra.DB, groupstore.NewPostgres),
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

func (m groupIdentityMembers) RemoveIdentity(ctx context.Context, groupID, identityID uuid.UUID) (removed bool, err error) {
	member := accessmodels.Actor{Kind: accessmodels.ActorIdentity, ID: identityID}
	err = m.runner.Run(ctx, func(ctx context.Context, _ accessservice.GroupMemberStores, tx *pgtx.Tx) error {
		members, err := m.members.Within(tx).RemoveMembers(ctx, groupID, []accessmodels.Actor{member})
		removed = len(members) > 0
		return err
	})
	return removed, err
}

type groupIdentityEffects struct{ w *Wiring }

type groupDeletePlan struct{ w *Wiring }

func (p groupDeletePlan) AllowsGroups(ctx context.Context, orgID uuid.UUID) bool {
	return p.ProjectPlan(ctx, orgID).Has(licensemodels.FeatureGroups)
}

func (p groupDeletePlan) ProjectPlan(ctx context.Context, orgID uuid.UUID) *licensemodels.Plan {
	return Resolve[*licenseservice.Service](p.w, licenseServiceName).GetPlan(ctx, orgID.String())
}

func (p groupDeletePlan) ProjectResourceLimits(ctx context.Context, orgID uuid.UUID) licensemodels.ResourceLimits {
	return Resolve[*licenseservice.Service](p.w, licenseServiceName).GetResourceLimits(ctx, orgID.String())
}

type groupProjectWritePermission struct{ w *Wiring }

func (p groupProjectWritePermission) GetProjectRules(ctx context.Context, actor *auth.Identity, projectID string) (*casl.Ability, error) {
	resolved, err := p.w.Services.Platform.Permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ProjectID: projectID, ActionProjectType: permission.ActionProjectTypeAny,
	})
	if err != nil {
		return nil, err
	}
	return resolved.Permission.Rules, nil
}

func (p groupProjectWritePermission) ResolveProjectRoles(ctx context.Context, scope *groupmodels.ProjectScope, slugs []string, ignoreMissing bool) ([]casl.RolePermission, accessmodels.CustomRoleIDs, error) {
	permissions := make([]casl.RolePermission, 0, len(slugs))
	ids := make(accessmodels.CustomRoleIDs)
	var missing []string
	for _, slug := range slugs {
		var rules []casl.Rule
		builtIn, ok := groupProjectBuiltInRules(slug)
		if ok {
			for _, rule := range builtIn {
				rules = append(rules, casl.Rule{Action: casl.StringList(rule.Action), Subject: casl.StringList(rule.Subject),
					Fields: casl.StringList(rule.Fields), Conditions: map[string]any(rule.Conditions), Inverted: rule.Inverted, Reason: rule.Reason,
				})
			}
		} else {
			role, err := Resolve[*accessservice.Roles](p.w, RolesServiceName).FindBySlug(ctx, accessmodels.ProjectRoles(scope.ID), slug)
			if err != nil {
				return nil, nil, err
			}
			if role == nil {
				missing = append(missing, slug)
				continue
			}
			ids[slug] = role.ID()
			rules, err = role.Rules()
			if err != nil {
				return nil, nil, err
			}
		}
		ability, err := casl.NewAbility(rules)
		if err != nil {
			return nil, nil, err
		}
		permissions = append(permissions, casl.RolePermission{Permission: ability, RoleSlug: slug})
	}
	if len(missing) > 0 && !ignoreMissing {
		return nil, nil, errutil.NotFound("Specified roles '%s' was not found in the project with ID '%s'", strings.Join(missing, ","), scope.ID)
	}
	return permissions, ids, nil
}

// TODO(port): projects — resolve product-specific rules through the project permission service.
func groupProjectBuiltInRules(slug string) ([]gocasl.JSONRule, bool) {
	switch slug {
	case project.RoleAdmin:
		return project.AdminPermissions, true
	case project.RoleMember:
		return project.MemberPermissions, true
	case project.RoleViewer:
		return project.ViewerPermissions, true
	case project.RoleNoAccess:
		return project.NoAccessPermissions, true
	case project.RoleKmsCryptographicOperator:
		return project.CryptographicOperatorPermissions, true
	case project.RoleCustom:
		return nil, true
	default:
		return nil, false
	}
}

type groupProjectWriteEffects struct {
	w       *Wiring
	cleanup *groupstore.ProjectCleanup
	runner  pgtx.Runner[*groupstore.ProjectCleanup]
}

func (e groupProjectWriteEffects) AssertNotApprover(ctx context.Context, projectID string, groupID uuid.UUID) error {
	return e.cleanup.AssertNotApprover(ctx, projectID, groupID)
}

func (e groupProjectWriteEffects) CleanupProjectGroup(ctx context.Context, tx *pgtx.Tx, member *accessmodels.Membership) error {
	return e.runner.Within(tx).Run(ctx, func(ctx context.Context, cleanup *groupstore.ProjectCleanup, tx *pgtx.Tx) error {
		if err := cleanup.DropOrphanedProjectPrivileges(ctx, member.ProjectID(), member.Actor().ID); err != nil {
			return err
		}
		// TODO(port): agentvault, alerting — clean up application memberships and out-of-scope alert recipients.
		event := eventmodels.Input{ID: uuid.New(), Type: "com.infisical.access-control.membership.removed.v1", Data: map[string]any{
			"membershipId": member.ID(), "scope": "project", "orgId": member.OrgID(), "projectId": member.ProjectID(),
			"resourceType": nil, "resourceId": nil, "actorType": "group", "actorId": member.Actor().ID,
		}}
		return Resolve[*eventservice.Service](e.w, ProvidedEvents).EmitIn(ctx, tx, []eventmodels.Input{event})
	})
}

func (e groupProjectWriteEffects) RecordProjectGroup(ctx context.Context, actor *auth.Identity, action groupservice.Action, projectID string, group *groupmodels.OrgGroup, roles []accessmodels.RoleInput, legacy bool) {
	groupID := group.ID.String()
	var event auditlog.Event
	switch action {
	case groupservice.ProjectGroupCreate:
		items := make([]auditlog.AddGroupToProjectEventMetadataRolesItem, 0, len(roles))
		for _, role := range roles {
			item := auditlog.AddGroupToProjectEventMetadataRolesItem{Role: role.Role, IsTemporary: role.IsTemporary}
			item.TemporaryMode, item.TemporaryRange, item.TemporaryAccessStartTime = groupRoleAuditWindow(role)
			items = append(items, item)
		}
		event = auditlog.Event{Type: auditlog.EventTypeAddGroupToProject, Metadata: auditlog.AddGroupToProjectEventMetadata{GroupID: groupID, GroupName: group.Name, Roles: items}}
	case groupservice.ProjectGroupUpdate:
		items := make([]auditlog.UpdateGroupProjectMembershipEventMetadataRolesItem, 0, len(roles))
		for _, role := range roles {
			item := auditlog.UpdateGroupProjectMembershipEventMetadataRolesItem{Role: role.Role, IsTemporary: role.IsTemporary}
			item.TemporaryMode, item.TemporaryRange, item.TemporaryAccessStartTime = groupRoleAuditWindow(role)
			items = append(items, item)
		}
		event = auditlog.Event{Type: auditlog.EventTypeUpdateGroupProjectMembership, Metadata: auditlog.UpdateGroupProjectMembershipEventMetadata{GroupID: groupID, GroupName: group.Name, Roles: items}}
	case groupservice.ProjectGroupDelete:
		event = auditlog.Event{Type: auditlog.EventTypeRemoveGroupFromProject, Metadata: auditlog.RemoveGroupFromProjectEventMetadata{GroupID: groupID, GroupName: group.Name}}
	default:
		return
	}
	e.w.Services.Platform.AuditLog.Record(ctx, actor, &auditlog.RecordInput{ProjectID: projectID, Event: event})
	if legacy && action == groupservice.ProjectGroupCreate {
		Resolve[*telemetryservice.Service](e.w, telemetryServiceName).Record(ctx, telemetryservice.Event{
			Name: telemetrymodels.EventGroupAddedToProject, DistinctID: telemetryservice.DistinctID(actor), OrganizationID: actor.OrgID.String(),
			Properties: map[string]any{"groupId": groupID, "projectId": projectID},
		})
	}
}

func groupRoleAuditWindow(role accessmodels.RoleInput) (mode, duration, start *string) {
	if !role.IsTemporary || role.TemporaryAccessStartTime == nil {
		return nil, nil, nil
	}
	relative, formatted := "relative", role.TemporaryAccessStartTime.Format(time.RFC3339Nano)
	return &relative, &role.TemporaryRange, &formatted
}

type groupDeleteCleanup struct{}

func (groupDeleteCleanup) CleanupGroupRemoval(context.Context, *pgtx.Tx, uuid.UUID, uuid.UUID, bool, []groupmodels.GroupActor) error {
	// TODO(port): pam-sessions, agentvault, alerting, memberships-groups — revoke sessions and reconcile personal values, recipients and orphan folder grants.
	return nil
}

func (e groupIdentityEffects) EmitGroupRemoval(ctx context.Context, tx *pgtx.Tx, groupID, orgID uuid.UUID, unlinked bool, members []groupmodels.GroupActor) error {
	const groupRemoved = "com.infisical.organization.group.removed.v1"
	const groupLinkRemoved = "com.infisical.organization.group-link.removed.v1"
	const membersPerEvent = 100
	actors := make([]accessservice.EventActor, 0, len(members))
	for _, member := range members {
		kind := accessmodels.ActorUser
		if member.Identity {
			kind = accessmodels.ActorIdentity
		}
		actors = append(actors, accessservice.EventActor{ActorType: string(kind), ActorID: member.ID})
	}
	events := make([]eventmodels.Input, 0, max(1, (len(actors)+membersPerEvent-1)/membersPerEvent))
	add := func(page []accessservice.EventActor) {
		if unlinked {
			events = append(events, eventmodels.Input{ID: uuid.New(), Type: groupLinkRemoved, Data: accessservice.GroupMembershipAddedData{
				GroupID: groupID, OrgID: orgID, Members: page,
			}})
			return
		}
		events = append(events, eventmodels.Input{ID: uuid.New(), Type: groupRemoved, Data: accessservice.GroupScopeData{
			GroupID: groupID, OrgIDs: []uuid.UUID{orgID}, Members: page,
		}})
	}
	if len(actors) == 0 {
		add(actors)
	}
	for page := range slices.Chunk(actors, membersPerEvent) {
		add(page)
	}
	// TODO(port): organizations — register the org-access reconciliation consumer for removal events.
	return Resolve[*eventservice.Service](e.w, ProvidedEvents).EmitIn(ctx, tx, events)
}

func (e groupIdentityEffects) RecordGroupRemoval(ctx context.Context, actor *auth.Identity, group *groupmodels.OrgGroup, unlinked bool) {
	id := group.ID.String()
	event := auditlog.Event{Type: auditlog.EventTypeDeleteGroup, Metadata: auditlog.DeleteGroupEventMetadata{
		GroupID: id, Name: group.Name, Slug: group.Slug,
	}}
	if unlinked {
		event = auditlog.Event{Type: auditlog.EventTypeUnlinkGroupFromSubOrg, Metadata: auditlog.UnlinkGroupFromSubOrgEventMetadata{
			GroupID: id, GroupName: group.Name,
		}}
	}
	e.w.Services.Platform.AuditLog.Record(ctx, actor, &auditlog.RecordInput{Event: event})
	if !unlinked {
		Resolve[*telemetryservice.Service](e.w, telemetryServiceName).Record(ctx, telemetryservice.Event{
			Name: telemetrymodels.EventGroupDeleted, DistinctID: telemetryservice.DistinctID(actor), OrganizationID: actor.OrgID.String(),
			Properties: map[string]any{"groupId": id, "name": group.Name},
		})
	}
}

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

func (e groupIdentityEffects) RecordIdentityChange(ctx context.Context, actor *auth.Identity, group *groupmodels.OrgGroup, identityID uuid.UUID, removing bool) {
	groupKey, memberKey := group.ID.String(), identityID.String()
	event := auditlog.Event{Type: auditlog.EventTypeAddIdentityToGroup, Metadata: auditlog.AddIdentityToGroupEventMetadata{
		GroupID: groupKey, GroupName: group.Name, IdentityID: memberKey,
	}}
	telemetryEvent := telemetrymodels.EventGroupMemberAdded
	if removing {
		event = auditlog.Event{Type: auditlog.EventTypeRemoveIdentityFromGroup, Metadata: auditlog.RemoveIdentityFromGroupEventMetadata{
			GroupID: groupKey, GroupName: group.Name, IdentityID: memberKey,
		}}
		telemetryEvent = telemetrymodels.EventGroupMemberRemoved
	}
	e.w.Services.Platform.AuditLog.Record(ctx, actor, &auditlog.RecordInput{Event: event})
	Resolve[*telemetryservice.Service](e.w, telemetryServiceName).Record(ctx, telemetryservice.Event{
		Name: telemetryEvent, DistinctID: telemetryservice.DistinctID(actor), OrganizationID: actor.OrgID.String(),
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

func (p groupIdentityPermission) AssertGroupDelete(ctx context.Context, actor *auth.Identity) error {
	ability, err := p.actorAbility(ctx, actor)
	if err != nil {
		return err
	}
	return ability.Assert("delete", orgSubjectGroups, nil)
}

func (p groupIdentityPermission) AssertDeleteBoundary(ctx context.Context, actor *auth.Identity, roles []string) error {
	return p.assertGroupBoundary(ctx, actor, roles, "delete", "Failed to delete a more privileged group")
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

func (p groupIdentityPermission) AssertIdentityBoundary(ctx context.Context, actor *auth.Identity, roles []string, removing bool) error {
	action, message := "add-identities", "Failed to add identity to more privileged group"
	if removing {
		action, message = "remove-identities", "Failed to remove identity from more privileged group"
	}
	return p.assertGroupBoundary(ctx, actor, roles, action, message)
}

func (p groupIdentityPermission) assertGroupBoundary(ctx context.Context, actor *auth.Identity, roles []string, action, message string) error {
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
		Actions: []string{action}, Subject: orgSubjectGroups, Message: message,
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
