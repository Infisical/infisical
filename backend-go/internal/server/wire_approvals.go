package server

import (
	"context"

	"github.com/jackc/pgx/v5"

	approvalshandler "github.com/infisical/api/internal/domain/platform/approvals/handler"
	approvalsservice "github.com/infisical/api/internal/domain/platform/approvals/service"
	approvalsstore "github.com/infisical/api/internal/domain/platform/approvals/store"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// The approvals service is provided as "platform/approvals". Products put an action behind approval by
// calling its RegisterType from their own wire file; until a type is registered its routes answer 501.
func init() {
	var handler *approvalshandler.Handler
	RegisterDomain(Domain{
		Name: "platform/approvals",
		Build: func(ctx context.Context, w *Wiring) error {
			newStores := func(conn pgtx.Conn) approvalsstore.Stores {
				return approvalsstore.Stores{
					Policies: approvalsstore.NewPolicyStore(conn),
					Requests: approvalsstore.NewRequestStore(conn),
					Grants:   approvalsstore.NewGrantStore(conn),
				}
			}
			svc := approvalsservice.New(ctx, w.Logger, &approvalsservice.Deps{
				Tx:             pgtx.NewRunner(w.Infra.DB, newStores),
				Stores:         newStores(pgtx.PoolConn(w.Infra.DB)),
				ProjectRoles:   approvalProjectRoles{w.Services.Platform.Permission},
				ProjectMembers: approvalProjectMembers{w.Infra.DB},
				AutoApproval:   approvalAutoApprovalConfigs{w.Infra.DB},
			})
			Provide(w, "platform/approvals", svc)
			handler = approvalshandler.New(svc, approvalAudit{w.Services.Platform.AuditLog}, map[string]approvalshandler.TypeRoutes{
				"pam-access":        {AllowRequestCreation: true},
				"cert-request":      {},
				"cert-revocation":   {},
				"cert-deletion":     {},
				"cert-code-signing": {AllowRequestCreation: true},
				"secret-change":     {AutoApprovalOnly: true},
			})
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/approval-policies", handler.Register)
			w.Router.Route("/api/v1/delegated-approvals", handler.RegisterDelegated)
		},
	})
}

type approvalProjectRoles struct{ permission *permission.Service }

func (p approvalProjectRoles) HasProjectRole(ctx context.Context, actor *auth.Identity, projectID, role string) (bool, error) {
	result, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeAny,
	})
	if err != nil {
		return false, err
	}
	return result.HasRole(role), nil
}

// TODO(port): membership. Reads the memberships table until the membership unit exposes listMembers.
type approvalProjectMembers struct{ db pg.DB }

func (m approvalProjectMembers) ListProjectUserIDs(ctx context.Context, orgID, projectID string) ([]string, error) {
	rows, err := m.db.Replica().Query(ctx, `
		SELECT DISTINCT "actorUserId"::text FROM memberships
		WHERE scope = 'project' AND "scopeOrgId" = @orgId::uuid AND "scopeProjectId" = @projectId AND "actorUserId" IS NOT NULL`,
		pgx.NamedArgs{"orgId": orgID, "projectId": projectID})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list project members").WithErrf("approvalProjectMembers(project=%s): %w", projectID, err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list project members").WithErrf("approvalProjectMembers(project=%s): %w", projectID, err)
	}
	return ids, nil
}

// TODO(port): approvals auto-approval. Only reports which policies store rules, so they are refused rather
// than presented without them.
type approvalAutoApprovalConfigs struct{ db pg.DB }

func (a approvalAutoApprovalConfigs) PoliciesWithConfig(ctx context.Context, policyIDs []string) (map[string]bool, error) {
	configured := map[string]bool{}
	if len(policyIDs) == 0 {
		return configured, nil
	}
	rows, err := a.db.Replica().Query(ctx, `
		SELECT "policyId"::text FROM approval_policy_auto_approval_rules WHERE "policyId" = ANY(@ids::uuid[])
		UNION
		SELECT "policyId"::text FROM approval_policy_auto_approval_inputs WHERE "policyId" = ANY(@ids::uuid[])`,
		pgx.NamedArgs{"ids": policyIDs})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load auto-approval rules").WithErrf("approvalAutoApprovalConfigs: %w", err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load auto-approval rules").WithErrf("approvalAutoApprovalConfigs: %w", err)
	}
	for _, id := range ids {
		configured[id] = true
	}
	return configured, nil
}

type approvalAudit struct{ audit *auditlog.Service }

func (a approvalAudit) Record(ctx context.Context, actor *auth.Identity, event approvalshandler.AuditEvent) {
	var ev auditlog.Event
	switch event.Action {
	case approvalshandler.AuditPolicyCreate:
		ev.Type = auditlog.EventTypeApprovalPolicyCreate
		ev.Metadata = auditlog.ApprovalPolicyCreateEventMetadata{PolicyType: event.PolicyType, Name: event.Name}
	case approvalshandler.AuditPolicyList:
		ev.Type = auditlog.EventTypeApprovalPolicyList
		ev.Metadata = auditlog.ApprovalPolicyListEventMetadata{PolicyType: event.PolicyType, Count: event.Count}
	case approvalshandler.AuditPolicyGet:
		ev.Type = auditlog.EventTypeApprovalPolicyGet
		ev.Metadata = auditlog.ApprovalPolicyGetEventMetadata{PolicyType: event.PolicyType, PolicyID: event.PolicyID, Name: event.Name}
	case approvalshandler.AuditPolicyUpdate:
		ev.Type = auditlog.EventTypeApprovalPolicyUpdate
		ev.Metadata = auditlog.ApprovalPolicyUpdateEventMetadata{PolicyType: event.PolicyType, PolicyID: event.PolicyID, Name: event.Name}
	case approvalshandler.AuditPolicyDelete:
		ev.Type = auditlog.EventTypeApprovalPolicyDelete
		ev.Metadata = auditlog.ApprovalPolicyDeleteEventMetadata{PolicyType: event.PolicyType, PolicyID: event.PolicyID}
	default:
		return
	}
	a.audit.Record(ctx, actor, &auditlog.RecordInput{Event: ev, ProjectID: event.ProjectID})
}
