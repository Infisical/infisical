package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	accessmodels "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	accessstore "github.com/infisical/api/internal/domain/platform/accesscontrol/store"
	approvalshandler "github.com/infisical/api/internal/domain/platform/approvals/handler"
	approvalsmodels "github.com/infisical/api/internal/domain/platform/approvals/models"
	approvalsservice "github.com/infisical/api/internal/domain/platform/approvals/service"
	approvalsstore "github.com/infisical/api/internal/domain/platform/approvals/store"
	eventsmodels "github.com/infisical/api/internal/domain/platform/events/models"
	eventsservice "github.com/infisical/api/internal/domain/platform/events/service"
	kmsservice "github.com/infisical/api/internal/domain/platform/kmscore/service"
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
			conn := pgtx.PoolConn(w.Infra.DB)
			newStores := func(conn pgtx.Conn) approvalsstore.Stores {
				return approvalsstore.Stores{
					Policies: approvalsstore.NewPolicyStore(conn),
					Requests: approvalsstore.NewRequestStore(conn),
					Grants:   approvalsstore.NewGrantStore(conn),

					DelegatedPolicies: approvalsstore.NewDelegatedPolicyStore(conn),
					DelegatedRequests: approvalsstore.NewDelegatedRequestStore(conn),
					AutoApproval:      approvalsstore.NewAutoApprovalStore(conn),
				}
			}
			svc := approvalsservice.New(ctx, w.Logger, &approvalsservice.Deps{
				Tx:             pgtx.NewRunner(w.Infra.DB, newStores),
				Stores:         newStores(conn),
				ProjectRoles:   approvalProjectRoles{w.Services.Platform.Permission},
				ProjectMembers: approvalProjectMembers{w.Infra.DB},
				ProjectCiphers: approvalProjectCiphers{w},
				Outbox:         approvalOutbox{w},
				ProjectAccess:  approvalProjectRoles{w.Services.Platform.Permission},
				OrgAccess:      approvalOrgAccess{accessstore.NewGrantsPostgres(conn)},
				UserGroups:     approvalUserGroups{conn: conn, tx: pgtx.NewRunner(w.Infra.DB, func(conn pgtx.Conn) pgtx.Conn { return conn })},
			})
			registerApprovalTypes(w, svc, approvalsstore.NewPolicyStore(conn))
			Provide(w, "platform/approvals", svc)
			Provide(w, "platform/resourcecleanup/approvals", svc)
			handler = approvalshandler.New(svc, approvalAudit{w.Services.Platform.AuditLog, w.Infra.DB}, map[string]approvalshandler.TypeRoutes{
				"pam-access":        {AllowRequestCreation: true, RequestAuthModes: []auth.AuthMode{auth.AuthModeJWT, auth.AuthModeOAuth}},
				"cert-request":      {},
				"cert-revocation":   {},
				"cert-deletion":     {},
				"cert-code-signing": {AllowRequestCreation: true},
				"secret-change":     {AutoApprovalOnly: true},
			}, approvalRequesterLookup{w.Infra.DB})
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/approval-policies", handler.Register)
			w.Router.Route("/api/v1/delegated-approvals", handler.RegisterDelegated)
		},
	})
}

type approvalProjectCiphers struct{ w *Wiring }

func (c approvalProjectCiphers) ProjectCipher(ctx context.Context, projectID string) (approvalsservice.Cipher, error) {
	return Resolve[*kmsservice.DataKeys](c.w, KmsCoreDataKeys).ProjectCipher(ctx, projectID)
}

type approvalOutbox struct{ w *Wiring }

func (o approvalOutbox) EmitIn(ctx context.Context, tx *pgtx.Tx, events []approvalsservice.OutboxEvent) error {
	inputs := make([]eventsmodels.Input, len(events))
	for i, e := range events {
		inputs[i] = eventsmodels.Input{ID: e.ID, Type: e.Type, Data: e.Data}
	}
	return Resolve[*eventsservice.Service](o.w, ProvidedEvents).EmitIn(ctx, tx, inputs)
}

type approvalProjectRoles struct{ permission *permission.Service }

func (p approvalProjectRoles) HasProjectRole(ctx context.Context, actor *auth.Identity, projectID, role string) (bool, error) {
	result, err := p.projectPermission(ctx, actor, projectID)
	if err != nil {
		return false, err
	}
	return result.HasRole(role), nil
}

func (p approvalProjectRoles) projectPermission(ctx context.Context, actor *auth.Identity, projectID string) (*permission.GetProjectPermissionResult, error) {
	return p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeAny,
	})
}

func (p approvalProjectRoles) AssertProjectAccess(ctx context.Context, actor *auth.Identity, projectID string) error {
	_, err := p.projectPermission(ctx, actor, projectID)
	return err
}

func (p approvalProjectRoles) CanProject(ctx context.Context, actor *auth.Identity, projectID, action, subject string) (bool, error) {
	result, err := p.projectPermission(ctx, actor, projectID)
	if err != nil {
		return false, err
	}
	return result.Permission.Rules.Can(action, subject, nil), nil
}

type approvalOrgAccess struct{ grants accessstore.Grants }

func (a approvalOrgAccess) AssertOrgMember(ctx context.Context, actor *auth.Identity, orgID string) error {
	if actor.OrgID.String() != orgID {
		return errutil.Forbidden("Your token is scoped to organization with ID %s, but this resource belongs to a different organization.", actor.OrgID).WithName("PermissionDeniedError")
	}
	holder := accessmodels.Actor{Kind: accessmodels.ActorKind(actor.Actor), ID: actor.ActorID}
	grants, err := a.grants.FindActorGrants(ctx, holder, accessmodels.OrgScope(actor.OrgID))
	if err != nil {
		return err
	}
	if !grants.HasMembership() {
		return errutil.Forbidden("You are not a member of this organization with ID %s. Please assign this %s to the organization with the appropriate permissions, then try again.", orgID, holder.Kind).WithName("PermissionDeniedError")
	}
	return nil
}

// TODO(port): accesscontrol. Replace when it can list a user's groups in an org within a transaction.
type approvalUserGroups struct {
	conn pgtx.Conn
	tx   pgtx.Runner[pgtx.Conn]
}

func (a approvalUserGroups) UserGroupIDs(ctx context.Context, actor *auth.Identity, tx *pgtx.Tx) (ids []string, err error) {
	read := func(ctx context.Context, conn pgtx.Conn, _ *pgtx.Tx) error {
		rows, err := conn.Reader(pgtx.Replica).Query(ctx, `
			SELECT ug."groupId"::text FROM user_group_membership ug
			WHERE ug."userId" = @userId AND EXISTS (
				SELECT 1 FROM memberships m WHERE m."actorGroupId" = ug."groupId"
					AND m.scope = 'organization' AND m."scopeOrgId" = @orgId
			)`, pgx.NamedArgs{"userId": actor.ActorID, "orgId": actor.OrgID})
		if err == nil {
			ids, err = pgx.CollectRows(rows, pgx.RowTo[string])
		}
		if err != nil {
			return errutil.DatabaseErr("Failed to list user groups").WithErr(err)
		}
		return nil
	}
	if tx == nil {
		err = read(ctx, a.conn, nil)
	} else {
		err = a.tx.Within(tx).Run(ctx, read)
	}
	return ids, err
}

// TODO(port): user-accounts. Replace when the user account lookup is available.
type approvalRequesterLookup struct{ db pg.DB }

func (a approvalRequesterLookup) UserDisplayName(ctx context.Context, actor *auth.Identity) (string, error) {
	var first, last string
	err := a.db.Replica().QueryRow(ctx, `SELECT COALESCE("firstName", ''), COALESCE("lastName", '') FROM users WHERE id = $1`, actor.ActorID).Scan(&first, &last)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", errutil.Unauthorized("You are not allowed to access this resource")
	}
	if err != nil {
		return "", errutil.DatabaseErr("Failed to load requester name").WithErr(err)
	}
	return strings.TrimSpace(first + " " + last), nil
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

func (m approvalProjectMembers) ListProjectGroupIDs(ctx context.Context, orgID, projectID string) ([]string, error) {
	rows, err := m.db.Replica().Query(ctx, `
		SELECT DISTINCT "actorGroupId"::text FROM memberships
		WHERE scope = 'project' AND "scopeOrgId" = @orgId::uuid AND "scopeProjectId" = @projectId AND "actorGroupId" IS NOT NULL`,
		pgx.NamedArgs{"orgId": orgID, "projectId": projectID})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list project members").WithErrf("approvalProjectMembers.groups(project=%s): %w", projectID, err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list project members").WithErrf("approvalProjectMembers.groups(project=%s): %w", projectID, err)
	}
	return ids, nil
}

type approvalAudit struct {
	audit *auditlog.Service
	db    pg.DB
}

func (a approvalAudit) Record(ctx context.Context, actor *auth.Identity, event *approvalshandler.AuditEvent) {
	if event.Request != nil && event.Request.Type() == string(approvalsmodels.PolicyTypePamAccess) {
		if ev, ok := a.pamEvent(ctx, actor, event); ok {
			a.audit.Record(ctx, actor, &auditlog.RecordInput{Event: ev, ProjectID: event.ProjectID})
			return
		}
	}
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
	case approvalshandler.AuditRequestList:
		ev.Type = auditlog.EventTypeApprovalRequestList
		ev.Metadata = auditlog.ApprovalRequestListEventMetadata{PolicyType: event.PolicyType, Count: event.Count}
	case approvalshandler.AuditRequestCreate, approvalshandler.AuditRequestGet, approvalshandler.AuditRequestApprove,
		approvalshandler.AuditRequestBreakGlass, approvalshandler.AuditRequestReject, approvalshandler.AuditRequestCancel:
		ev = approvalRequestAuditEvent(event)
	case approvalshandler.AuditGrantList:
		ev.Type = auditlog.EventTypeApprovalRequestGrantList
		ev.Metadata = auditlog.ApprovalRequestGrantListEventMetadata{PolicyType: event.PolicyType, Count: event.Count}
	case approvalshandler.AuditGrantGet:
		ev.Type = auditlog.EventTypeApprovalRequestGrantGet
		ev.Metadata = auditlog.ApprovalRequestGrantGetEventMetadata{PolicyType: event.PolicyType, GrantID: event.GrantID, Status: event.Status}
	case approvalshandler.AuditGrantRevoke:
		ev.Type = auditlog.EventTypeApprovalRequestGrantRevoke
		ev.Metadata = auditlog.ApprovalRequestGrantRevokeEventMetadata{PolicyType: event.PolicyType, GrantID: event.GrantID, RevocationReason: event.Reason}
	default:
		return
	}
	a.audit.Record(ctx, actor, &auditlog.RecordInput{Event: ev, ProjectID: event.ProjectID})
}

func approvalRequestAuditEvent(event *approvalshandler.AuditEvent) auditlog.Event {
	r := event.Request
	requester := r.Requester()
	metadata := approvalRequestSubject(r)
	metadata["policyType"], metadata["approvalRequestId"] = r.Type(), r.ID()
	metadata["requesterName"], metadata["requesterEmail"] = requester.Name, requester.Email
	ev := auditlog.Event{Metadata: metadata}
	switch event.Action {
	case approvalshandler.AuditRequestCreate:
		ev.Type = auditlog.EventTypeApprovalRequestCreate
		metadata["requestDuration"] = event.Duration
		if event.Reason != nil {
			metadata["justification"] = *event.Reason
		}
	case approvalshandler.AuditRequestGet:
		ev.Type = auditlog.EventTypeApprovalRequestGet
		metadata["status"] = r.Status()
	case approvalshandler.AuditRequestApprove, approvalshandler.AuditRequestBreakGlass:
		ev.Type = auditlog.EventTypeApprovalRequestApprove
	case approvalshandler.AuditRequestReject:
		ev.Type = auditlog.EventTypeApprovalRequestReject
	case approvalshandler.AuditRequestCancel:
		ev.Type = auditlog.EventTypeApprovalRequestCancel
	default:
		return auditlog.Event{}
	}
	if event.Comment != nil {
		metadata["comment"] = *event.Comment
	}
	return ev
}

// TODO(port): pam. Use the PAM account and folder readers when they are available.
func (a approvalAudit) pamEvent(ctx context.Context, actor *auth.Identity, event *approvalshandler.AuditEvent) (auditlog.Event, bool) {
	switch event.Action {
	case approvalshandler.AuditRequestCreate, approvalshandler.AuditRequestApprove,
		approvalshandler.AuditRequestReject, approvalshandler.AuditRequestBreakGlass, approvalshandler.AuditGrantRevoke:
	default:
		return auditlog.Event{}, false
	}
	request := event.Request
	var data struct {
		AccountID  *string `json:"accountId"`
		FolderID   *string `json:"folderId"`
		Duration   string  `json:"duration"`
		AccessType string  `json:"accessType"`
		Reason     *string `json:"reason"`
	}
	if err := json.Unmarshal(request.Payload(), &data); err != nil {
		return auditlog.Event{}, false
	}
	var accountName, folderName *string
	var policies json.RawMessage
	if err := a.db.Replica().QueryRow(ctx, `
		SELECT (SELECT a.name FROM pam_accounts a WHERE a.id = @accountId AND a."projectId" = @projectId),
		       (SELECT f.name FROM pam_folders f WHERE f.id = @folderId AND f."projectId" = @projectId),
		       (SELECT t.policies FROM pam_accounts a JOIN pam_account_templates t ON t.id = a."templateId"
		          WHERE a.id = @accountId AND a."projectId" = @projectId)
	`, pgx.NamedArgs{"accountId": data.AccountID, "folderId": data.FolderID, "projectId": request.ProjectID()}).
		Scan(&accountName, &folderName, &policies); err != nil {
		accountName, folderName, policies = nil, nil, nil
	}
	requester := request.Requester()
	ev := auditlog.Event{}
	switch event.Action {
	case approvalshandler.AuditRequestCreate:
		if data.AccountID == nil || data.FolderID == nil {
			return ev, false
		}
		if data.AccessType == "" {
			data.AccessType = "session"
		}
		ev.Type = auditlog.EventTypePamAccessRequestCreate
		ev.Metadata = auditlog.PamAccessRequestCreateEventMetadata{
			RequestID: request.ID(), AccountID: *data.AccountID, AccountName: accountName, FolderID: *data.FolderID,
			FolderName: folderName, RequesterName: &requester.Name, RequesterEmail: &requester.Email,
			Duration: data.Duration, AccessType: data.AccessType, Reason: data.Reason,
		}
	case approvalshandler.AuditRequestApprove, approvalshandler.AuditRequestReject:
		ev.Type = auditlog.EventTypePamAccessRequestReview
		ev.Metadata = auditlog.PamAccessRequestReviewEventMetadata{
			RequestID: request.ID(), AccountID: data.AccountID, AccountName: accountName, FolderID: data.FolderID,
			FolderName: folderName, RequesterName: &requester.Name, RequesterEmail: &requester.Email,
			Status: string(request.Status()), Comment: event.Comment,
		}
	case approvalshandler.AuditGrantRevoke:
		ev.Type = auditlog.EventTypePamAccessGrantRevoke
		ev.Metadata = auditlog.PamAccessGrantRevokeEventMetadata{
			RequestID: request.ID(), GrantID: event.GrantID, AccountID: data.AccountID, AccountName: accountName,
			FolderID: data.FolderID, FolderName: folderName, GranteeName: &requester.Name, GranteeEmail: &requester.Email,
		}
	case approvalshandler.AuditRequestBreakGlass:
		if event.GrantID == "" {
			return ev, false
		}
		var policyID, policyName *string
		var approverCount int
		if id := request.PolicyID(); id != nil {
			policy, err := approvalsstore.NewPolicyStore(pgtx.PoolConn(a.db)).FindByID(ctx, *id)
			if err == nil && policy != nil {
				name := policy.Name()
				approvers := make(map[approvalsmodels.Approver]struct{})
				for _, approver := range policy.AllApprovers() {
					approvers[approver] = struct{}{}
				}
				policyID, policyName, approverCount = id, &name, len(approvers)
			}
		}
		ev.Type = auditlog.EventTypePamAccessPolicyBypassed
		ev.Metadata = auditlog.PamAccessPolicyBypassedEventMetadata{
			PolicyType: request.Type(), PolicyID: policyID, PolicyName: policyName, RequestID: request.ID(),
			GrantID: event.GrantID, GranteeUserID: actor.ActorID.String(), GranteeName: &requester.Name, GranteeEmail: &requester.Email,
			AccountID: data.AccountID, AccountName: accountName, FolderID: data.FolderID, FolderName: folderName, ResourceName: folderName,
			AccessDuration: pamAuditDuration(data.Duration, policies), BypassReason: *event.Comment, ApproverCount: approverCount,
		}
	default:
		return ev, false
	}
	return ev, true
}

func pamAuditDuration(requested string, config json.RawMessage) string {
	duration, ok := approvalsmodels.ParseDuration(requested)
	if !ok || duration <= 0 {
		return requested
	}
	var policies struct {
		RequiresApproval  bool `json:"requires-approval"`
		MaxAccessDuration int  `json:"max-access-duration"`
	}
	if json.Unmarshal(config, &policies) == nil && policies.RequiresApproval &&
		policies.MaxAccessDuration >= 60 && policies.MaxAccessDuration <= 604800 {
		duration = min(duration, time.Duration(policies.MaxAccessDuration)*time.Second)
	}
	if duration%time.Second != 0 {
		return requested
	}
	for _, unit := range []struct {
		value  time.Duration
		suffix string
	}{{24 * time.Hour, "d"}, {time.Hour, "h"}, {time.Minute, "m"}, {time.Second, "s"}} {
		if duration%unit.value == 0 {
			return fmt.Sprintf("%d%s", duration/unit.value, unit.suffix)
		}
	}
	return requested
}

func approvalRequestSubject(request *approvalsmodels.Request) map[string]any {
	out := map[string]any{}
	var data map[string]any
	if json.Unmarshal(request.Payload(), &data) != nil {
		return out
	}
	copyFields := func(keys ...string) {
		for _, key := range keys {
			if value, ok := data[key]; ok {
				out[key] = value
			}
		}
	}
	switch request.Type() {
	case "cert-request":
		copyFields("certificateRequestId", "profileName")
		if csr, ok := data["certificateRequest"].(map[string]any); ok {
			if name, ok := csr["commonName"]; ok {
				out["commonName"] = name
			}
		}
		var renewal map[string]any
		if fields, ok := data["renewal"].(map[string]any); ok {
			renewal = fields
		}
		for _, key := range []string{"certificateId", "certificateName"} {
			fallback := "renewalOf" + strings.ToUpper(key[:1]) + key[1:]
			for _, value := range []any{renewal[key], data[fallback]} {
				if text, ok := value.(string); ok && text != "" {
					out[key] = text
					break
				}
			}
		}
	case "cert-revocation", "cert-deletion":
		copyFields("certificateId", "commonName", "profileName")
		for _, key := range []string{"friendlyName", "commonName", "serialNumber"} {
			if text, ok := data[key].(string); ok && text != "" {
				out["certificateName"] = text
				break
			}
		}
	case "cert-code-signing":
		copyFields("signerId", "signerName")
	}
	return out
}

// approvalDeletedGrants resolves the approvals service at call time: Build order is undefined, so
// platform/accesscontrol may build its privileges service before approvals exists.
type approvalDeletedGrants struct{ w *Wiring }

func (a approvalDeletedGrants) CloseDeletedPrivilegeGrants(ctx context.Context, tx *pgtx.Tx, grantIDs []uuid.UUID) error {
	return Resolve[*approvalsservice.Service](a.w, "platform/approvals").CloseDeletedPrivilegeGrants(ctx, tx, grantIDs)
}
