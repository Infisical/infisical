package server

import (
	"context"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/infisical/gocasl"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	accessservice "github.com/infisical/api/internal/domain/platform/accesscontrol/service"
	groupmodels "github.com/infisical/api/internal/domain/platform/group/models"
	notificationmodels "github.com/infisical/api/internal/domain/platform/inappnotifications/models"
	notificationservice "github.com/infisical/api/internal/domain/platform/inappnotifications/service"
	projectmemberhandler "github.com/infisical/api/internal/domain/platform/projectmember/handler"
	projectmembermodels "github.com/infisical/api/internal/domain/platform/projectmember/models"
	projectmemberservice "github.com/infisical/api/internal/domain/platform/projectmember/service"
	projectmemberstore "github.com/infisical/api/internal/domain/platform/projectmember/store"
	telemetrymodels "github.com/infisical/api/internal/domain/platform/telemetry/models"
	telemetryservice "github.com/infisical/api/internal/domain/platform/telemetry/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/mail"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *projectmemberhandler.Handler
	RegisterDomain(Domain{
		Name: "platform/projectmember",
		Build: func(ctx context.Context, w *Wiring) error {
			members := projectmemberstore.NewPostgres(pgtx.PoolConn(w.Infra.DB))
			svc := projectmemberservice.New(ctx, w.Logger, &projectmemberservice.Deps{
				Store:             members,
				Usernames:         federatedUsernames{members},
				OrgPermission:     projectMemberOrgPermission{w.Services.Platform.Permission},
				ProjectPermission: projectMemberPermission{w.Services.Platform.Permission},
				Update: projectmemberservice.UpdateDeps{
					Permission: projectMemberUpdatePermission{groupProjectWritePermission{w}},
					Plan:       groupDeletePlan{w}, Effects: projectMemberUpdateEffects{w},
					Tx: pgtx.NewRunner(w.Infra.DB, projectmemberstore.NewPostgres),
				},
				Removal: projectMemberRemovalEffects{
					w: w, reader: projectmemberstore.NewRemovalCleanup(pgtx.PoolConn(w.Infra.DB)),
					runner: pgtx.NewRunner(w.Infra.DB, projectmemberstore.NewRemovalCleanup),
				},
				Invitation: projectMemberInvitationEffects{w, projectmemberstore.NewRemovalCleanup(pgtx.PoolConn(w.Infra.DB))},
				Identity: projectMemberIdentityEffects{
					w: w, cleanup: pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) pgtx.Conn { return c }),
				},
			})
			Provide(w, "platform/projectmember", svc)
			handler = projectmemberhandler.New(svc)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/projects", handler.Register)
			w.Router.Route("/api/v1/workspace", handler.RegisterWorkspaceV1)
			w.Router.Route("/api/v2/workspace", handler.RegisterWorkspaceV2)
			w.Router.Route("/api/v1/projects", handler.RegisterIdentityMemberships)
			w.Router.Route("/api/v2/workspace", handler.RegisterDeprecatedIdentityMemberships)
			w.Router.Route("/api/v1/organization", handler.RegisterOrganizationIdentityMemberships)
			w.Router.Route("/api/v1/additional-privilege/identity", handler.RegisterIdentityPrivileges)
		},
	})
}

type projectMemberPermission struct{ permission *permission.Service }

type projectMemberUpdatePermission struct{ groupProjectWritePermission }

func (p projectMemberUpdatePermission) ResolveMemberRoles(ctx context.Context, scope *projectmembermodels.Project, slugs []string, ignoreMissing bool) ([]casl.RolePermission, access.CustomRoleIDs, error) {
	return p.ResolveProjectRoles(ctx, &groupmodels.ProjectScope{ID: scope.ID, OrgID: scope.OrgID, Type: scope.Type}, slugs, ignoreMissing)
}

type projectMemberUpdateEffects struct{ w *Wiring }

type projectMemberInvitationEffects struct {
	w     *Wiring
	store *projectmemberstore.RemovalCleanup
}

func (projectMemberInvitationEffects) EnsureOrganizationInvitations(context.Context, *auth.Identity, []string) error {
	// TODO(port): organizations — use the organization invitation service when it is ported.
	return errutil.NotImplemented("Organization invitations are not yet supported for project memberships")
}

func (e projectMemberInvitationEffects) CompleteInvitation(ctx context.Context, actor *auth.Identity, p *projectmembermodels.Project, members []*access.Membership, targets []projectmembermodels.InviteTarget, roles []string, legacy, canonical bool) error {
	added := make(map[uuid.UUID]bool, len(members))
	userIDs := make([]string, 0, len(members))
	ids := make([]uuid.UUID, 0, len(members))
	auditMembers := make([]map[string]string, 0, len(members))
	for _, member := range members {
		id := member.Actor().ID
		added[id] = true
		ids = append(ids, id)
		userIDs = append(userIDs, id.String())
		auditMember := map[string]string{"userId": id.String(), "email": ""}
		if !legacy {
			auditMember["membershipId"] = member.ID().String()
		}
		auditMembers = append(auditMembers, auditMember)
	}
	if len(ids) > 0 && !legacy {
		if err := e.store.ClearProjectAccessRequests(ctx, p.ID, ids); err != nil {
			return err
		}
	}
	var emails []string
	var notices []notificationservice.CreateInput
	for _, target := range targets {
		user := target.User
		if !added[user.ID] {
			continue
		}
		if legacy {
			notices = append(notices, notificationservice.CreateInput{UserID: user.ID.String(), OrgID: actor.OrgID.String(),
				Type: notificationmodels.TypeProjectInvitation, Title: "Project Invitation", Body: fmt.Sprintf("You've been invited to join the project **%s**.", p.Name)})
		}
		if user.Email != nil && *user.Email != "" && (legacy || target.DirectStatus == nil || *target.DirectStatus == access.OrgMembershipAccepted) {
			emails = append(emails, *user.Email)
		}
	}
	if len(notices) > 0 {
		if err := Resolve[*notificationservice.Service](e.w, InAppNotificationsService).CreateUserNotifications(ctx, notices); err != nil {
			return err
		}
	}
	if len(emails) > 0 {
		if _, err := Resolve[mail.Mailer](e.w, Mailer).SendMail(ctx, mail.Message{
			Template: mail.TemplateWorkspaceInvite, SubjectLine: "Infisical project invitation", Recipients: emails,
			Substitutions: map[string]string{"workspaceName": p.Name, "callback_url": e.w.Infra.Config.SiteURL + "/login"},
		}); err != nil {
			return err
		}
	}
	if len(ids) > 0 {
		groupIdentityEffects{e.w}.EmitIdentityUsage(ctx, p.OrgID)
		if !legacy {
			invalidateProjectMemberRoster(ctx, e.w, p.ID)
		}
	}
	metadata := map[string]any{"members": auditMembers}
	if !legacy {
		metadata["roles"] = roles
	}
	e.w.Services.Platform.AuditLog.Record(ctx, actor, &auditlog.RecordInput{ProjectID: p.ID, Event: auditlog.Event{
		Type: auditlog.EventTypeAddBatchProjectMember, Metadata: metadata,
	}})
	if canonical {
		Resolve[*telemetryservice.Service](e.w, telemetryServiceName).Record(ctx, telemetryservice.Event{
			Name: telemetrymodels.EventProjectMembershipCreated, DistinctID: telemetryservice.DistinctID(actor),
			OrganizationID: actor.OrgID.String(), Properties: map[string]any{"projectId": p.ID, "userIds": userIDs, "roles": roles},
		})
	}
	return nil
}

type projectMemberRemovalEffects struct {
	w      *Wiring
	reader *projectmemberstore.RemovalCleanup
	runner pgtx.Runner[*projectmemberstore.RemovalCleanup]
}

func (e projectMemberRemovalEffects) AssertNotApprovers(ctx context.Context, projectID string, users []uuid.UUID, action string) error {
	return e.reader.AssertNotApprovers(ctx, projectID, users, action)
}

func (e projectMemberRemovalEffects) CleanRemovedMembers(ctx context.Context, tx *pgtx.Tx, members []*access.Membership, kind projectmemberservice.RemovalKind) error {
	return e.runner.Within(tx).Run(ctx, func(ctx context.Context, cleanup *projectmemberstore.RemovalCleanup, _ *pgtx.Tx) error {
		// TODO(port): agent-vault, approvals, alerting — clear personal values, application approvers and out-of-scope recipients.
		ids := make([]uuid.UUID, 0, len(members))
		for _, member := range members {
			ids = append(ids, member.Actor().ID)
		}
		projectID := members[0].ProjectID()
		if err := cleanup.DeleteResourceMemberships(ctx, projectID, ids); err != nil {
			return err
		}
		if kind == projectmemberservice.RemoveOne {
			return nil
		}
		if err := cleanup.DeleteSecretReminders(ctx, projectID, ids); err != nil {
			return err
		}
		if kind == projectmemberservice.RemoveMany {
			return cleanup.DeleteDirectProjectKeys(ctx, projectID, ids)
		}
		return nil
	})
}

func (e projectMemberRemovalEffects) RecordRemoval(ctx context.Context, actor *auth.Identity, kind projectmemberservice.RemovalKind, canonical bool, members []*access.Membership) {
	projectID := members[0].ProjectID()
	orgID := actor.OrgID
	if kind == projectmemberservice.Leave {
		orgID = members[0].OrgID()
	}
	groupIdentityEffects{e.w}.EmitIdentityUsage(ctx, orgID)
	invalidateProjectMemberRoster(ctx, e.w, projectID)
	ids := make([]string, 0, len(members))
	for _, member := range members {
		id := member.Actor().ID.String()
		ids = append(ids, id)
		if kind != projectmemberservice.Leave {
			e.w.Services.Platform.AuditLog.Record(ctx, actor, &auditlog.RecordInput{ProjectID: projectID, Event: auditlog.Event{
				Type: auditlog.EventTypeRemoveProjectMember, Metadata: auditlog.RemoveProjectMemberEventMetadata{UserID: id},
			}})
		}
	}
	if canonical {
		Resolve[*telemetryservice.Service](e.w, telemetryServiceName).Record(ctx, telemetryservice.Event{
			Name: telemetrymodels.EventProjectMembershipDeleted, DistinctID: telemetryservice.DistinctID(actor),
			OrganizationID: actor.OrgID.String(), Properties: map[string]any{"projectId": projectID, "userIds": ids},
		})
	}
}

func invalidateProjectMemberRoster(ctx context.Context, w *Wiring, projectID string) {
	const folderRosterTTL = 10 * time.Minute
	if _, err := w.Infra.KeyStore.IncrementSeededWithExpiry(ctx, "project-folder-access-roster-version:"+projectID, time.Now().UnixMilli(), folderRosterTTL); err != nil {
		w.Logger.WarnContext(ctx, "Failed to invalidate project folder access roster", "projectId", projectID, "error", err)
	}
}

type projectMemberIdentityEffects struct {
	w       *Wiring
	cleanup pgtx.Runner[pgtx.Conn]
}

func (e projectMemberIdentityEffects) CleanProjectIdentity(ctx context.Context, tx *pgtx.Tx, removed *access.Membership) error {
	orgID, projectID, identityID := removed.OrgID(), removed.ProjectID(), removed.Actor().ID
	if err := (groupAccessEvents{e.w}).Emit(ctx, tx, []accessservice.Event{{
		ID: uuid.New(), Type: "com.infisical.access-control.membership.removed.v1",
		Data: map[string]any{"membershipId": removed.ID(), "scope": "project", "orgId": orgID, "projectId": projectID,
			"resourceType": nil, "resourceId": nil, "actorType": "identity", "actorId": identityID},
	}}); err != nil {
		return err
	}
	return e.cleanup.Within(tx).Run(ctx, func(ctx context.Context, c pgtx.Conn, _ *pgtx.Tx) error {
		// TODO(port): access-control — use the resource membership removal service.
		if _, err := c.Writer().Exec(ctx, `DELETE FROM memberships WHERE scope='resource' AND "scopeOrgId"=$1 AND "scopeProjectId"=$2 AND "actorIdentityId"=$3`, orgID, projectID, identityID); err != nil {
			return errutil.DatabaseErr("remove identity resource memberships").WithErr(err)
		}
		// TODO(port): agent-vault — clear personal values without surviving application grants.
		var hasPersonalValues bool
		if err := c.Reader(pgtx.Primary).QueryRow(ctx, `SELECT EXISTS (
			SELECT 1 FROM agent_vault_personal_values v JOIN agent_vault_services s ON s.id=v."serviceId"
			WHERE s."projectId"=$1 AND v."identityId"=$2)`, projectID, identityID).Scan(&hasPersonalValues); err != nil {
			return errutil.DatabaseErr("check identity personal values").WithErr(err)
		}
		if hasPersonalValues {
			return errutil.NotImplemented("Agent Vault identity personal value cleanup is not implemented")
		}
		// TODO(port): alerting — delegate transactional alert lifecycle cleanup.
		if _, err := c.Writer().Exec(ctx, `DELETE FROM alerts WHERE "orgId"=$1 AND "projectId"=$2 AND "resourceType"='identity.authentication' AND "resourceId"=$3`, orgID, projectID, identityID.String()); err != nil {
			return errutil.DatabaseErr("delete project identity alerts").WithErr(err)
		}
		return nil
	})
}

func (e projectMemberIdentityEffects) RecordProjectIdentityChange(ctx context.Context, actor *auth.Identity, projectID string, identityID uuid.UUID, canonicalDelete bool) {
	groupIdentityEffects{e.w}.EmitIdentityUsage(ctx, actor.OrgID)
	invalidateProjectMemberRoster(ctx, e.w, projectID)
	if canonicalDelete {
		e.w.Services.Platform.AuditLog.Record(ctx, actor, &auditlog.RecordInput{ProjectID: projectID, Event: auditlog.Event{
			Type: auditlog.EventTypeDeleteIdentityProjectMembership, Metadata: auditlog.DeleteIdentityProjectMembershipEventMetadata{IdentityID: identityID.String()},
		}})
	}
}

func (e projectMemberUpdateEffects) RecordRoleUpdate(ctx context.Context, actor *auth.Identity, projectID string, userID uuid.UUID, slugs []string) {
	Resolve[*telemetryservice.Service](e.w, telemetryServiceName).Record(ctx, telemetryservice.Event{
		Name: telemetrymodels.EventProjectMembershipRoleUpdated, DistinctID: telemetryservice.DistinctID(actor),
		OrganizationID: actor.OrgID.String(), Properties: map[string]any{"projectId": projectID, "userId": userID.String(), "roles": slugs},
	})
}

func (p projectMemberPermission) AssertReadMembers(ctx context.Context, actor *auth.Identity, projectID string) error {
	result, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeAny,
	})
	if err != nil {
		return err
	}
	if !gocasl.Can(result.Permission.Ability, project.MemberActionRead, project.MemberSubject{}) {
		return errutil.Forbidden("You are not allowed to read on %s", project.SubMember).WithName("PermissionDenied")
	}
	return nil
}

// projectMemberOrgPermission checks the Member subject against the actor's organization grants.
// TODO(port): organizations — replace with the organization permission service once it is ported.
type projectMemberOrgPermission struct{ permission *permission.Service }

func (p projectMemberOrgPermission) AssertReadMembers(ctx context.Context, actor *auth.Identity) error {
	return orgAuditLogRules(p).assert(ctx, actor, "read", "member")
}

type federatedUsernames struct{ store projectmemberstore.Store }

func (f federatedUsernames) Canonical(ctx context.Context, projectID, identifier string) (string, error) {
	username, ambiguous, err := f.store.FindFederatedUsername(ctx, projectID, identifier)
	if err != nil {
		return "", err
	}
	if ambiguous {
		return "", errutil.BadRequest("Identifier(s) '%s' match more than one SSO account in this organization. Use the user's email address instead, or contact support to resolve the duplicate.", identifier)
	}
	return username, nil
}
