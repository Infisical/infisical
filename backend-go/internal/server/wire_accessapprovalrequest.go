package server

import (
	"context"
	"encoding/json"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	approvalmodels "github.com/infisical/api/internal/domain/platform/approvals/models"
	approvalsservice "github.com/infisical/api/internal/domain/platform/approvals/service"
	approvalstore "github.com/infisical/api/internal/domain/platform/approvals/store"
	projectstore "github.com/infisical/api/internal/domain/platform/projects/store"
	accessmodels "github.com/infisical/api/internal/domain/secretsmanager/accessapprovalpolicy/models"
	accessstore "github.com/infisical/api/internal/domain/secretsmanager/accessapprovalpolicy/store"
	requesthandler "github.com/infisical/api/internal/domain/secretsmanager/accessapprovalrequest/handler"
	requestservice "github.com/infisical/api/internal/domain/secretsmanager/accessapprovalrequest/service"
	requeststore "github.com/infisical/api/internal/domain/secretsmanager/accessapprovalrequest/store"
	policyservice "github.com/infisical/api/internal/domain/secretsmanager/secretchangepolicy/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/gocasl"
)

func init() {
	var requests *requesthandler.Handler
	RegisterDomain(Domain{
		Name: "accessApprovalRequests",
		Build: func(ctx context.Context, w *Wiring) error {
			conn := pgtx.PoolConn(w.Infra.DB)
			svc := requestservice.New(ctx, w.Logger, &requestservice.Deps{
				Store:        requeststore.NewPostgres(conn),
				Projects:     accessRequestProjects{projectstore.NewPostgres(conn)},
				Permissions:  accessRequestPermissions{secretApprovalPermissions{w.Services.Platform.Permission}},
				Policies:     accessRequestPolicies{accessstore.NewPostgres(conn)},
				Environments: accessRequestEnvironments{conn},
				Delegated:    accessRequestDelegated{w},
				Groups:       accessRequestGroups{approvalUserGroups{conn: conn}},
				Roles:        accessRequestRoles{w.Services.Platform.Permission},
				Reviews:      accessRequestReviews{w: w, requests: approvalstore.NewRequestStore(conn)},
				Plans:        secretChangePlans{w},
				Approvals:    accessRequestApprovals{w},
				Grants:       accessRequestGrants{pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) pgtx.Conn { return c })},
			})
			requests = requesthandler.New(svc, w.Services.Platform.AuditLog, webhookTelemetry{w})
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/access-approvals/requests", func(r *route.Router) { requests.Register(r) })
		},
	})
}

type accessRequestProjects struct{ store projectstore.Store }

func (p accessRequestProjects) FindBySlug(ctx context.Context, orgID uuid.UUID, slug string) (*requestservice.Project, error) {
	found, err := p.store.FindBySlug(ctx, orgID, slug)
	if err != nil || found == nil {
		return nil, err
	}
	upgrading := found.Version() == 1 && found.Record().UpgradeStatus != nil && *found.Record().UpgradeStatus == "IN_PROGRESS"
	return &requestservice.Project{ID: found.ID(), Name: found.Name(), OrgID: found.OrgID().String(), UpgradeInProgress: upgrading}, nil
}

func (p accessRequestProjects) FindByID(ctx context.Context, projectID string) (*requestservice.Project, error) {
	found, err := p.store.FindByID(ctx, projectID)
	if err != nil || found == nil {
		return nil, err
	}
	return &requestservice.Project{ID: found.ID(), Name: found.Name(), OrgID: found.OrgID().String()}, nil
}

type accessRequestPermissions struct{ inner secretApprovalPermissions }

func (p accessRequestPermissions) Resolve(ctx context.Context, actor *auth.Identity, projectID string) (requestservice.Checker, error) {
	checker, err := p.inner.Resolve(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	return accessRequestChecker{checker.(secretApprovalChecker).ability}, nil
}

type accessRequestChecker struct{ ability *gocasl.Ability }

func (c accessRequestChecker) CanReadApprovalRequests() bool {
	return gocasl.Can(c.ability, project.ApprovalRequestActionRead, project.ApprovalRequestsSubject{})
}

func (c accessRequestChecker) AssertReadApprovalRequests() error {
	if !c.CanReadApprovalRequests() {
		return errutil.Forbidden("You are not allowed to %s on %s", "read", project.SubApprovalRequests).WithName("PermissionDenied")
	}
	return nil
}

func (c accessRequestChecker) AssertEditSecretApproval() error {
	return secretApprovalChecker{ability: c.ability}.Assert(policyservice.ActionEdit)
}

func (c accessRequestChecker) CanManageMemberPrivileges(userEmail string) bool {
	member := project.MemberSubject{UserEmail: userEmail}
	return gocasl.Can(c.ability, project.MemberActionAssignAdditionalPrivileges, member) ||
		gocasl.Can(c.ability, project.MemberActionGrantPrivileges, member)
}

type accessRequestPolicies struct{ store accessstore.Store }

func (p accessRequestPolicies) FindByID(ctx context.Context, policyID string) (*accessmodels.Policy, error) {
	found, err := p.store.Find(ctx, accessstore.Filter{PolicyID: &policyID})
	if err != nil || len(found) == 0 {
		return nil, err
	}
	return found[0], nil
}

func (p accessRequestPolicies) FindForProject(ctx context.Context, projectID string) ([]*accessmodels.Policy, error) {
	return p.store.Find(ctx, accessstore.Filter{ProjectID: &projectID})
}

// accessRequestEnvironments reads project_environments directly, as the TS projectEnvDAL.find does.
// TODO(port): projects — use the project environment store once it lists a project's environments.
type accessRequestEnvironments struct{ conn pgtx.Conn }

func (e accessRequestEnvironments) ListForProject(ctx context.Context, projectID string) ([]requestservice.Environment, error) {
	rows, err := e.conn.Reader(pgtx.Replica).Query(ctx, `SELECT id::text, slug, name FROM project_environments
		WHERE "projectId" = @projectId ORDER BY position`, pgx.NamedArgs{"projectId": projectID})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find project environments").WithErr(err)
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (requestservice.Environment, error) {
		var env requestservice.Environment
		return env, row.Scan(&env.ID, &env.Slug, &env.Name)
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find project environments").WithErr(err)
	}
	return out, nil
}

type accessRequestDelegated struct{ w *Wiring }

func (d accessRequestDelegated) ListRequests(ctx context.Context, requestIDs []string) ([]requestservice.DelegatedStatus, error) {
	found, err := Resolve[*approvalsservice.Service](d.w, "platform/approvals").ListDelegatedRequests(ctx, requestIDs)
	if err != nil {
		return nil, err
	}
	out := make([]requestservice.DelegatedStatus, 0, len(found))
	for _, r := range found {
		rec := r.Record()
		status := requestservice.DelegatedStatus{RequestID: rec.RequestID, Status: string(rec.Status), StatusReason: rec.Details.StatusReason}
		if rec.Details.Provider != nil {
			status.Provider = rec.Details.Provider
		}
		out = append(out, status)
	}
	return out, nil
}

// accessRequestGrants ports approvalGrantService.revokeActive plus additionalPrivilegeDAL.delete({ grantId }) in one transaction.
type accessRequestGrants struct{ tx pgtx.Runner[pgtx.Conn] }

func (g accessRequestGrants) RevokeActive(ctx context.Context, grantID, revokedByUserID string) (revoked bool, err error) {
	err = g.tx.Run(ctx, func(ctx context.Context, c pgtx.Conn, _ *pgtx.Tx) error {
		grants := approvalstore.NewGrantStore(c)
		grant, err := grants.FindByIDForUpdate(ctx, grantID)
		if err != nil || grant == nil || grant.Status() != approvalmodels.GrantStatusActive {
			return err
		}
		if err := grant.Revoke(&revokedByUserID, nil, time.Now()); err != nil {
			return err
		}
		if _, err := grants.Save(ctx, grant); err != nil {
			return err
		}
		if _, err := c.Writer().Exec(ctx, `DELETE FROM additional_privileges WHERE "grantId" = @grantId`, pgx.NamedArgs{"grantId": grantID}); err != nil {
			return errutil.DatabaseErr("Failed to delete additional privileges").WithErr(err)
		}
		revoked = true
		return nil
	})
	return revoked, err
}

type accessRequestGroups struct{ groups approvalUserGroups }

func (g accessRequestGroups) ActorGroupIDs(ctx context.Context, actor *auth.Identity) ([]string, error) {
	return g.groups.UserGroupIDs(ctx, actor, nil)
}

func (d accessRequestDelegated) approvals() *approvalsservice.Service {
	return Resolve[*approvalsservice.Service](d.w, "platform/approvals")
}

func (d accessRequestDelegated) IsDelegated(ctx context.Context, requestID string) (bool, error) {
	found, err := d.approvals().FindDelegatedRequest(ctx, requestID)
	return found != nil, err
}

func (d accessRequestDelegated) Retry(ctx context.Context, requestID string) (*requestservice.DelegatedPolicy, error) {
	_, policy, err := d.approvals().RetryDelegatedDispatch(ctx, requestID)
	if err != nil {
		return nil, err
	}
	return &requestservice.DelegatedPolicy{PolicyID: policy.PolicyID(), Type: string(policy.Type())}, nil
}

func (d accessRequestDelegated) Cancel(ctx context.Context, requestID string) (*requestservice.Cancelled, error) {
	request, err := d.approvals().CancelDelegatedRequest(ctx, requestID)
	if err != nil || request == nil {
		return nil, err
	}
	rec := request.Record()
	return &requestservice.Cancelled{Status: string(rec.Status), UpdatedAt: rec.UpdatedAt}, nil
}

// accessRequestRoles approximates TS permission.grants.active().every(isBuiltIn(NoAccess)): the held roles skip no-access.
type accessRequestRoles struct{ permission *permission.Service }

func (r accessRequestRoles) OnlyNoAccess(ctx context.Context, actor *auth.Identity, projectID string) (bool, error) {
	held, err := r.permission.HeldProjectRolePermissions(ctx, actor.Actor, actor.ActorID, actor.OrgID, projectID)
	return err == nil && len(held) == 0, err
}

// accessRequestReviews records decisions through the shared approvals service, as TS approvalDecisionService does.
type accessRequestReviews struct {
	w        *Wiring
	requests approvalstore.RequestStore
}

func (r accessRequestReviews) approvals() *approvalsservice.Service {
	return Resolve[*approvalsservice.Service](r.w, "platform/approvals")
}

func (r accessRequestReviews) currentStep(ctx context.Context, requestID string) (*approvalmodels.RequestStepRecord, error) {
	request, err := r.requests.FindByIDPrimary(ctx, requestID)
	if err != nil || request == nil {
		return nil, err
	}
	for _, step := range request.Steps() {
		if step.StepNumber == request.CurrentStepNumber() {
			return &step, nil
		}
	}
	return nil, nil
}

func (r accessRequestReviews) CurrentStep(ctx context.Context, requestID string) (*requestservice.Step, error) {
	step, err := r.currentStep(ctx, requestID)
	if err != nil || step == nil {
		return nil, err
	}
	out := &requestservice.Step{}
	for _, a := range step.Approvers {
		if a.Type == approvalmodels.ApproverTypeUser {
			out.ApproverUserIDs = append(out.ApproverUserIDs, a.ID)
		} else {
			out.ApproverGroupIDs = append(out.ApproverGroupIDs, a.ID)
		}
	}
	for _, d := range step.Approvals {
		out.ReviewedBy = append(out.ReviewedBy, d.ApproverUserID)
	}
	return out, nil
}

// decision finds the actor's latest decision of the kind on the request, the review TS returns.
func (r accessRequestReviews) decision(ctx context.Context, actor *auth.Identity, requestID string, kind approvalmodels.Decision) (*requestservice.Decision, error) {
	request, err := r.requests.FindByIDPrimary(ctx, requestID)
	if err != nil {
		return nil, err
	}
	var found *approvalmodels.StepDecision
	if request != nil {
		for _, step := range request.Steps() {
			for i, d := range step.Approvals {
				if d.ApproverUserID == actor.ActorID.String() && d.Decision == kind {
					found = &step.Approvals[i]
				}
			}
		}
	}
	if found == nil {
		return nil, errutil.InternalServer("Review was not recorded on access request [requestId=%s]", requestID)
	}
	createdAt := time.Now()
	if found.CreatedAt != nil {
		createdAt = *found.CreatedAt
	}
	return &requestservice.Decision{ID: found.ID, Status: string(found.Decision), CreatedAt: createdAt}, nil
}

func (r accessRequestReviews) Approve(ctx context.Context, actor *auth.Identity, requestID string) (*requestservice.Decision, error) {
	if _, err := r.approvals().ApproveRequest(ctx, actor, string(approvalmodels.PolicyTypeSecretAccess), requestID, nil); err != nil {
		return nil, err
	}
	return r.decision(ctx, actor, requestID, approvalmodels.DecisionApproved)
}

func (r accessRequestReviews) Reject(ctx context.Context, actor *auth.Identity, requestID string) (*requestservice.Decision, error) {
	if _, err := r.approvals().RejectRequest(ctx, actor, string(approvalmodels.PolicyTypeSecretAccess), requestID, nil); err != nil {
		return nil, err
	}
	return r.decision(ctx, actor, requestID, approvalmodels.DecisionRejected)
}

func (r accessRequestReviews) BreakGlass(ctx context.Context, actor *auth.Identity, requestID, reason string) (*requestservice.Decision, error) {
	if _, err := r.approvals().BreakGlassRequest(ctx, actor, string(approvalmodels.PolicyTypeSecretAccess), requestID, reason); err != nil {
		return nil, err
	}
	return r.decision(ctx, actor, requestID, approvalmodels.DecisionApproved)
}

func (r accessRequestReviews) ExpireIfOverdue(ctx context.Context, requestID string) error {
	return r.approvals().ExpireRequestIfOverdue(ctx, requestID)
}

// accessRequestApprovals opens access requests through the shared approvals engine, where secret access
// policies and their grants live.
type accessRequestApprovals struct{ w *Wiring }

func (a accessRequestApprovals) approvals() *approvalsservice.Service {
	return Resolve[*approvalsservice.Service](a.w, "platform/approvals")
}

func (a accessRequestApprovals) MatchPolicy(ctx context.Context, projectID string, inputs json.RawMessage) (*string, error) {
	policy, err := a.approvals().MatchPolicy(ctx, string(approvalmodels.PolicyTypeSecretAccess), projectID, inputs)
	if err != nil || policy == nil {
		return nil, err
	}
	id := policy.ID()
	return &id, nil
}

func (a accessRequestApprovals) HasActiveGrant(ctx context.Context, actor *auth.Identity, projectID string, inputs json.RawMessage) (bool, error) {
	return a.approvals().HasActiveGrant(ctx, actor, string(approvalmodels.PolicyTypeSecretAccess), projectID, inputs)
}

func (a accessRequestApprovals) Open(ctx context.Context, in requestservice.OpenInput) (string, error) {
	userID := in.RequesterUserID
	created, err := a.approvals().OpenRequestFromPolicy(ctx, string(approvalmodels.PolicyTypeSecretAccess), approvalsservice.OpenFromPolicyInput{
		ProjectID: in.ProjectID, OrganizationID: in.OrgID, PolicyID: in.PolicyID, PolicyName: in.PolicyName,
		PolicyUpdatedAt: in.PolicyUpdatedAt, Payload: in.RequestData, Justification: in.Justification, ExpiresAt: in.ExpiresAt,
		Requester: approvalmodels.Requester{UserID: &userID, Name: in.RequesterName, Email: in.RequesterEmail},
	})
	if err != nil {
		return "", err
	}
	return created.ID(), nil
}
