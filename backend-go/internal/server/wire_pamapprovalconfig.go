package server

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/pam/approvalconfig/handler"
	"github.com/infisical/api/internal/domain/pam/approvalconfig/models"
	"github.com/infisical/api/internal/domain/pam/approvalconfig/service"
	"github.com/infisical/api/internal/domain/pam/approvalconfig/store"
	approvalmodels "github.com/infisical/api/internal/domain/platform/approvals/models"
	approvalservice "github.com/infisical/api/internal/domain/platform/approvals/service"
	workflowmodels "github.com/infisical/api/internal/domain/platform/workflowintegration/models"
	workflowservice "github.com/infisical/api/internal/domain/platform/workflowintegration/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var h *handler.Handler
	approvals := &pamApprovals{}
	RegisterDomain(Domain{
		Name: "pam/approvalconfig",
		Build: func(ctx context.Context, w *Wiring) error {
			conn := pgtx.PoolConn(w.Infra.DB)
			svc := service.New(ctx, w.Logger, &service.Deps{
				Store:      store.NewPostgres(conn),
				Membership: pamProductMembership{w.Services.Platform.Permission},
				Folders:    pamFolderSettings{conn},
				Policies: pamFolderPolicies{
					access: approvalTypeAccess{project: approvalProjectRoles{w.Services.Platform.Permission}, conn: conn},
					conn:   conn,
				},
				Approvals:    approvals,
				Integrations: orgWorkflowIntegrations{conn},
				Slack:        pamSlackLookup{w},
				Users:        pamApproverUsers{conn},
			})
			h = handler.New(svc, pamApprovalConfigAudit{w.Services.Platform.AuditLog}, pamProjectMiddleware(w))
			return nil
		},
		Mount: func(w *Wiring) {
			approvals.svc = Resolve[*approvalservice.Service](w, "platform/approvals")
			w.Router.Route("/api/v1/pam/folders", h.Register)
		},
	})
}

// pamApprovals is filled in at Mount, once the approvals domain has been built.
type pamApprovals struct{ svc *approvalservice.Service }

func (a *pamApprovals) GetScopeConfiguration(ctx context.Context, actor *auth.Identity, policyType string, scope approvalmodels.PolicyScope, scopeID string) (*approvalservice.ScopeConfiguration, error) {
	return a.svc.GetScopeConfiguration(ctx, actor, policyType, scope, scopeID)
}

func (a *pamApprovals) SetScopeConfiguration(ctx context.Context, actor *auth.Identity, policyType string, scope approvalmodels.PolicyScope, scopeID string, in *approvalservice.SetScopeConfigurationInput) (*string, error) {
	return a.svc.SetScopeConfiguration(ctx, actor, policyType, scope, scopeID, in)
}

// pamProductMembership fails with the permission service's error when the actor has no PAM project membership.
type pamProductMembership struct{ permission *permission.Service }

func (p pamProductMembership) VerifyProductMembership(ctx context.Context, actor *auth.Identity, projectID string) error {
	_, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypePAM,
	})
	return err
}

// pamFolderSettings reads and edits pam_folders directly.
// TODO(port): pam-core — replace with the PAM folder service once it is ported.
type pamFolderSettings struct{ conn pgtx.Conn }

func (f pamFolderSettings) FindFolder(ctx context.Context, id uuid.UUID) (*models.Folder, error) {
	folder := models.Folder{ID: id}
	// Read from the primary: the folder guards a write of its approval settings.
	err := f.conn.Reader(pgtx.Primary).QueryRow(ctx, `
		SELECT "projectId", name, "emailApproversOnRequest", "slackApproversWorkflowIntegrationId", "slackApproversAllowDecisions"
		FROM pam_folders WHERE id = $1`, id).Scan(&folder.ProjectID, &folder.Name, &folder.EmailApproversOnRequest,
		&folder.SlackApproversWorkflowIntegrationID, &folder.SlackApproversAllowDecisions)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find PAM folder").WithErrf("pamFolderSettings.FindFolder(id=%s): %w", id, err)
	}
	return &folder, nil
}

func (f pamFolderSettings) UpdateApproverSettings(ctx context.Context, id uuid.UUID, email *bool, slack *models.SlackApprovers) error {
	var integrationID *uuid.UUID
	var allowDecisions *bool
	if slack != nil {
		integrationID, allowDecisions = slack.WorkflowIntegrationID, &slack.AllowDecisions
	}
	_, err := f.conn.Writer().Exec(ctx, `
		UPDATE pam_folders SET
			"emailApproversOnRequest" = COALESCE(@email, "emailApproversOnRequest"),
			"slackApproversWorkflowIntegrationId" = CASE WHEN @setSlack THEN @integration ELSE "slackApproversWorkflowIntegrationId" END,
			"slackApproversAllowDecisions" = COALESCE(@allow, "slackApproversAllowDecisions"),
			"updatedAt" = now()
		WHERE id = @id`, pgx.NamedArgs{"email": email, "setSlack": slack != nil, "integration": integrationID, "allow": allowDecisions, "id": id})
	if err != nil {
		return errutil.DatabaseErr("Failed to update PAM folder").WithErrf("pamFolderSettings.UpdateApproverSettings(id=%s): %w", id, err)
	}
	return nil
}

// pamFolderPolicies reuses the approvals domain's PAM folder scope checks.
// TODO(port): pam-core — delegate to the PAM permission service once it is ported.
type pamFolderPolicies struct {
	access approvalTypeAccess
	conn   pgtx.Conn
}

func (p pamFolderPolicies) AssertCanManagePolicies(ctx context.Context, actor *auth.Identity, projectID string, folderID uuid.UUID) error {
	return p.access.folder().AssertCanManagePolicies(ctx, actor, projectID, folderID.String(), approvalmodels.PolicyActionEdit)
}

func (p pamFolderPolicies) AssertFolderMembers(ctx context.Context, actor *auth.Identity, projectID string, folderID uuid.UUID, approvers, bypassers []approvalmodels.Approver) error {
	check := func(named []approvalmodels.Approver, label string) error {
		for _, entry := range named {
			var found bool
			err := p.conn.Reader(pgtx.Replica).QueryRow(ctx, `
				SELECT EXISTS (SELECT 1 FROM memberships m
					WHERE m.scope = 'resource' AND m."scopeOrgId" = @org AND m."scopeProjectId" = @project
					AND m."scopeResourceType" = 'pam-folder' AND m."scopeResourceId" = @folder
					AND ((@isGroup AND m."actorGroupId" = @actor) OR (NOT @isGroup AND m."actorUserId" = @actor)))`,
				pgx.NamedArgs{"org": actor.OrgID, "project": projectID, "folder": folderID.String(), "isGroup": entry.IsGroup(), "actor": entry.ID}).Scan(&found)
			if err != nil {
				return errutil.DatabaseErr("Failed to check folder membership").WithErr(err)
			}
			if !found {
				return errutil.BadRequest("%s must be members of the folder", label)
			}
		}
		return nil
	}
	if err := check(approvers, "Approvers"); err != nil {
		return err
	}
	return check(bypassers, "Break-glass users")
}

// orgWorkflowIntegrations reads workflow_integrations directly.
// TODO(port): workflow-integrations — replace with the workflow integration service once it is ported.
type orgWorkflowIntegrations struct{ conn pgtx.Conn }

func (o orgWorkflowIntegrations) ListInOrg(ctx context.Context, orgID uuid.UUID, ids []uuid.UUID) ([]models.Integration, error) {
	rows, err := o.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT id, integration, slug, status = 'installed' FROM workflow_integrations WHERE "orgId" = $1 AND id = ANY($2)`, orgID, ids)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find workflow integrations").WithErr(err)
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (models.Integration, error) {
		var i models.Integration
		return i, row.Scan(&i.ID, &i.Provider, &i.Slug, &i.Installed)
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find workflow integrations").WithErr(err)
	}
	return out, nil
}

type pamApprovalConfigAudit struct{ audit *auditlog.Service }

func (a pamApprovalConfigAudit) RecordConfigUpdated(ctx context.Context, actor *auth.Identity, event handler.AuditEvent) error {
	metadata := auditlog.PamApprovalConfigUpdateEventMetadata{
		FolderID: event.FolderID.String(), PolicyID: event.Result.PolicyID, StepCount: event.Result.StepCount,
		NotificationConfigCount: event.Result.NotificationConfigCount, BreakGlassUserCount: event.Result.BreakGlassUserCount,
		AutoApprovalRuleCount: event.Result.AutoApprovalRuleCount, EmailApproversOnRequest: event.EmailApprovers,
		SlackApproversIntegrationSlug: event.Result.SlackIntegrationSlug,
	}
	if event.SlackApprovers != nil {
		if id := event.SlackApprovers.WorkflowIntegrationID; id != nil {
			s := id.String()
			metadata.SlackApproversWorkflowIntegrationID = &s
		}
		allow := event.SlackApprovers.AllowDecisions
		metadata.SlackApproversAllowDecisions = &allow
	}
	return a.audit.RecordOrFail(ctx, actor, &auditlog.RecordInput{
		ProjectID: event.ProjectID,
		Event:     auditlog.Event{Type: auditlog.EventTypePamApprovalConfigUpdate, Metadata: metadata},
	})
}

// pamSlackLookup resolves chat delivery per call: the workflow integration domain is built after this one.
type pamSlackLookup struct{ w *Wiring }

func (p pamSlackLookup) chat() *workflowservice.ChatDelivery {
	return Resolve[*workflowservice.ChatDelivery](p.w, ChatDeliveryServiceName)
}

func (p pamSlackLookup) DirectMessageReadiness(ctx context.Context, orgID, integrationID uuid.UUID) (string, error) {
	readiness, err := p.chat().SlackDirectMessageReadiness(ctx, workflowservice.IntegrationRef{OrgID: orgID.String(), IntegrationID: integrationID.String()})
	if err != nil || readiness == nil {
		return "", err
	}
	return string(*readiness), nil
}

func (p pamSlackLookup) FindUserByEmail(ctx context.Context, orgID, integrationID uuid.UUID, email string) (service.SlackUserLookup, error) {
	found, err := p.chat().FindSlackUserByEmail(ctx, workflowservice.IntegrationRef{OrgID: orgID.String(), IntegrationID: integrationID.String()}, email, nil)
	if err != nil {
		return service.SlackUserLookup{}, err
	}
	out := service.SlackUserLookup{
		Found:              found.Status == workflowservice.SlackUserFound,
		IntegrationMissing: found.Status == workflowservice.SlackIntegrationMissing,
		Refused:            found.Status == workflowservice.SlackDeliveryRefused,
	}
	out.AuthRejected = found.Refusal != nil && found.Refusal.Failure == workflowmodels.ChatPostAuthRejected
	return out, nil
}

// pamApproverUsers reads group memberships and user emails directly.
// TODO(port): platform-identity — replace with the user and group services once they are ported.
type pamApproverUsers struct{ conn pgtx.Conn }

func (p pamApproverUsers) GroupUserIDs(ctx context.Context, groupID string) ([]string, error) {
	rows, err := p.conn.Reader(pgtx.Replica).Query(ctx, `SELECT "userId"::text FROM user_group_membership WHERE "groupId" = $1`, groupID)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list group members").WithErr(err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list group members").WithErr(err)
	}
	return ids, nil
}

func (p pamApproverUsers) UserEmails(ctx context.Context, userIDs []string) (map[string]string, error) {
	rows, err := p.conn.Reader(pgtx.Replica).Query(ctx, `SELECT id::text, COALESCE(email, '') FROM users WHERE id = ANY($1::uuid[])`, userIDs)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list users").WithErr(err)
	}
	defer rows.Close()
	out := map[string]string{}
	for rows.Next() {
		var id, email string
		if err := rows.Scan(&id, &email); err != nil {
			return nil, errutil.DatabaseErr("Failed to list users").WithErr(err)
		}
		out[id] = email
	}
	return out, rows.Err()
}
