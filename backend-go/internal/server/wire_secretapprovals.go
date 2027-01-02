package server

import (
	"context"

	alertservice "github.com/infisical/api/internal/domain/platform/alerting/service"
	alertstore "github.com/infisical/api/internal/domain/platform/alerting/store"
	approvalsservice "github.com/infisical/api/internal/domain/platform/approvals/service"
	approvalstore "github.com/infisical/api/internal/domain/platform/approvals/store"
	envstore "github.com/infisical/api/internal/domain/platform/projectenv/store"
	secretapprovals "github.com/infisical/api/internal/domain/secretsmanager/secretapprovals/handler"
	policyhandler "github.com/infisical/api/internal/domain/secretsmanager/secretchangepolicy/handler"
	policyservice "github.com/infisical/api/internal/domain/secretsmanager/secretchangepolicy/service"
	policystore "github.com/infisical/api/internal/domain/secretsmanager/secretchangepolicy/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/gocasl"
)

// TODO(port): secret-approvals-sharing — secret change policy writes, secret change requests and access approvals still answer 501.
func init() {
	var policies *policyhandler.Handler
	RegisterDomain(Domain{
		Name: "secretApprovals",
		Build: func(ctx context.Context, w *Wiring) error {
			conn := pgtx.PoolConn(w.Infra.DB)
			svc := policyservice.New(ctx, w.Logger, &policyservice.Deps{
				Policies:      policystore.NewPostgres(conn),
				Tx:            pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) policystore.Store { return policystore.NewPostgres(c) }),
				Lifecycle:     secretChangePolicyLifecycle{w: w, policies: pgtx.NewRunner(w.Infra.DB, approvalstore.NewPolicyStore)},
				Alerts:        secretChangePolicyAlerts{w},
				Permissions:   secretApprovalPermissions{w.Services.Platform.Permission},
				Environments:  ruleEnvironments{envstore.NewPostgres(conn)},
				AutoApprovals: approvalstore.NewAutoApprovalStore(conn),
			})
			Provide(w, "secretsmanager/secretchangepolicy", svc)
			policies = policyhandler.New(svc, webhookTelemetry{w})
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v2/secret-approvals", func(r *route.Router) {
				policies.RegisterV2(r)
				secretapprovals.RegisterSecretApprovalPolicies(r)
			})
			w.Router.Route("/api/v1/secret-approvals", func(r *route.Router) {
				policies.RegisterV1(r)
				secretapprovals.RegisterDeprecatedSecretApprovalPolicies(r)
			})
			w.Router.Route("/api/v1/secret-approval-requests", secretapprovals.RegisterSecretApprovalRequests)
			w.Router.Route("/api/v1/access-approvals/policies", secretapprovals.RegisterAccessApprovalPolicies)
			w.Router.Route("/api/v1/access-approvals/requests", secretapprovals.RegisterAccessApprovalRequests)
		},
	})
}

type secretApprovalPermissions struct{ permission *permission.Service }

func (p secretApprovalPermissions) Resolve(ctx context.Context, actor *auth.Identity, projectID string) (policyservice.Checker, error) {
	result, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeSecretManager,
	})
	if err != nil {
		return nil, err
	}
	return secretApprovalChecker{ability: result.Permission.Ability}, nil
}

type secretApprovalChecker struct{ ability *gocasl.Ability }

func (c secretApprovalChecker) Assert(action policyservice.Action) error {
	actions := map[policyservice.Action]gocasl.ActionFor[project.SecretApprovalSubject]{
		policyservice.ActionRead: project.SecretApprovalActionRead, policyservice.ActionCreate: project.SecretApprovalActionCreate,
		policyservice.ActionEdit: project.SecretApprovalActionEdit, policyservice.ActionDelete: project.SecretApprovalActionDelete,
	}
	if !gocasl.Can(c.ability, actions[action], project.SecretApprovalSubject{}) {
		return errutil.Forbidden("You are not allowed to %s on %s", action, project.SubSecretApproval).WithName("PermissionDenied")
	}
	return nil
}

type secretChangePolicyLifecycle struct {
	w        *Wiring
	policies pgtx.Runner[approvalstore.PolicyStore]
}

func (l secretChangePolicyLifecycle) LockPolicy(ctx context.Context, tx *pgtx.Tx, policyID string) (bool, error) {
	found := false
	err := l.policies.Within(tx).Run(ctx, func(ctx context.Context, st approvalstore.PolicyStore, _ *pgtx.Tx) error {
		policy, err := st.FindByIDForUpdate(ctx, policyID)
		found = policy != nil
		return err
	})
	return found, err
}

func (l secretChangePolicyLifecycle) DeletePolicy(ctx context.Context, tx *pgtx.Tx, policyID string, revokedByUserID *string) error {
	_, err := Resolve[*approvalsservice.Service](l.w, "platform/approvals").DeletePolicyInTx(ctx, tx, policyID, revokedByUserID)
	return err
}

// secretChangePolicyResourceType is the alert resource type TS files secret change policy alerts under.
const secretChangePolicyResourceType = "secret.change-policy"

type secretChangePolicyAlerts struct{ w *Wiring }

func (a secretChangePolicyAlerts) DeleteForPolicy(ctx context.Context, tx *pgtx.Tx, policyID string) error {
	_, err := Resolve[*alertservice.Service](a.w, AlertingServiceName).DeleteForResources(ctx, tx,
		alertstore.Selector{ResourceType: secretChangePolicyResourceType, ResourceIDs: []string{policyID}})
	return err
}
