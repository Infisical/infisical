package server

import (
	"context"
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
				Grants:       accessRequestGrants{pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) pgtx.Conn { return c })},
			})
			requests = requesthandler.New(svc, w.Services.Platform.AuditLog)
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
