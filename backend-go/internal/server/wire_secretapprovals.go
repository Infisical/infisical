package server

import (
	"context"
	"slices"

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
	"github.com/jackc/pgx/v5"

	approvalmodels "github.com/infisical/api/internal/domain/platform/approvals/models"
	license "github.com/infisical/api/internal/domain/platform/license/models"
	licenses "github.com/infisical/api/internal/domain/platform/license/service"
	projectstore "github.com/infisical/api/internal/domain/platform/projects/store"
	policymodels "github.com/infisical/api/internal/domain/secretsmanager/secretchangepolicy/models"
)

// TODO(port): secret-approvals-sharing — secret change policy writes, secret change requests and access approvals still answer 501.
func init() {
	var policies *policyhandler.Handler
	RegisterDomain(Domain{
		Name: "secretApprovals",
		Build: func(ctx context.Context, w *Wiring) error {
			conn := pgtx.PoolConn(w.Infra.DB)
			svc := policyservice.New(ctx, w.Logger, &policyservice.Deps{
				Policies: policystore.NewPostgres(conn),
				Tx: pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) policyservice.Stores {
					return policyservice.Stores{Policies: policystore.NewPostgres(c), Approvals: approvalstore.NewPolicyStore(c),
						AutoApprovals: approvalstore.NewAutoApprovalStore(c)}
				}),
				Lifecycle:     secretChangePolicyLifecycle{w: w, policies: pgtx.NewRunner(w.Infra.DB, approvalstore.NewPolicyStore)},
				Alerts:        secretChangePolicyAlerts{w},
				Permissions:   secretApprovalPermissions{w.Services.Platform.Permission},
				Environments:  secretChangeEnvironments{ruleEnvironments{envstore.NewPostgres(conn)}, conn},
				AutoApprovals: secretChangeAutoApprovals{approvalstore.NewAutoApprovalStore(conn), w},
				Projects:      secretChangeProjects{projectstore.NewPostgres(conn)},
				Plans:         secretChangePlans{w},
				Users:         approverUsers{conn},
				Members:       projectSubjects{conn},
				Limits:        approvalPolicyLimits{w},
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

// secretChangeEnvironments reads project_environments directly, as the TS projectEnvDAL.find does.
// TODO(port): projects — use the project environment store once it can find by several slugs.
type secretChangeEnvironments struct {
	ruleEnvironments
	conn pgtx.Conn
}

func (e secretChangeEnvironments) FindBySlugs(ctx context.Context, projectID string, slugs []string) ([]policymodels.Environment, error) {
	rows, err := e.conn.Reader(pgtx.Replica).Query(ctx, `SELECT id, name, slug FROM project_environments
		WHERE "projectId" = @projectId AND slug = ANY(@slugs)`, pgx.NamedArgs{"projectId": projectID, "slugs": slugs})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find project environments").WithErr(err)
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (policymodels.Environment, error) {
		var env policymodels.Environment
		return env, row.Scan(&env.ID, &env.Name, &env.Slug)
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find project environments").WithErr(err)
	}
	return out, nil
}

type secretChangeAutoApprovals struct {
	approvalstore.AutoApprovalStore
	w *Wiring
}

func (a secretChangeAutoApprovals) Validate(ctx context.Context, orgID, projectID string, config *approvalmodels.AutoApprovalConfig) (*approvalmodels.AutoApprovalConfig, error) {
	return Resolve[*approvalsservice.Service](a.w, "platform/approvals").
		ValidateAutoApproval(ctx, string(approvalmodels.PolicyTypeSecretChange), orgID, projectID, config)
}

type secretChangeProjects struct{ store projectstore.Store }

func (p secretChangeProjects) Version(ctx context.Context, projectID string) (*int, error) {
	project, err := p.store.FindByID(ctx, projectID)
	if err != nil || project == nil {
		return nil, err
	}
	version := project.Version()
	return &version, nil
}

type secretChangePlans struct{ w *Wiring }

func (p secretChangePlans) AllowsSecretApproval(ctx context.Context, orgID string) (bool, error) {
	return Resolve[*licenses.Service](p.w, licenseServiceName).GetPlan(ctx, orgID).Has(license.FeatureSecretApproval), nil
}

type approvalPolicyLimits struct{ w *Wiring }

func (l approvalPolicyLimits) PoliciesPerEnvironmentCapped(ctx context.Context, orgID string) bool {
	return ruleLimits(l).limits(ctx, orgID).Max(license.ResourceApprovalPoliciesPerEnvironment) != nil
}

func (l approvalPolicyLimits) AssertPoliciesPerEnvironment(ctx context.Context, orgID string, used int, describe func(int) string) error {
	return ruleLimits(l).limits(ctx, orgID).AssertWithin(license.ResourceApprovalPoliciesPerEnvironment, used, 1, describe)
}

// approverUsers reads users directly, as the TS userDAL.find does.
// TODO(port): user-accounts — use the user store once it can find by several usernames.
type approverUsers struct{ conn pgtx.Conn }

func (u approverUsers) IDsByUsername(ctx context.Context, usernames []string) (map[string]string, error) {
	rows, err := u.conn.Reader(pgtx.Replica).Query(ctx, `SELECT id::text, username FROM users WHERE username = ANY(@names)`,
		pgx.NamedArgs{"names": usernames})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find users").WithErr(err)
	}
	out := map[string]string{}
	var id, name string
	_, err = pgx.ForEachRow(rows, []any{&id, &name}, func() error {
		out[name] = id
		return nil
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find users").WithErr(err)
	}
	return out, nil
}

// projectSubjects ports projectDAL.findEffectiveProjectSubjectsMembership.
// TODO(port): projects — use the project membership service once it answers this.
type projectSubjects struct{ conn pgtx.Conn }

func (p projectSubjects) EffectiveMembers(ctx context.Context, orgID, projectID string, userIDs, groupIDs []string) ([]string, []string, error) {
	if len(userIDs) == 0 && len(groupIDs) == 0 {
		return nil, nil, nil
	}
	if userIDs == nil {
		userIDs = []string{}
	}
	if groupIDs == nil {
		groupIDs = []string{}
	}
	rows, err := p.conn.Reader(pgtx.Replica).Query(ctx, `SELECT m."actorUserId"::text, ugm."userId"::text, m."actorGroupId"::text
		FROM memberships m
		JOIN projects p ON p.id = m."scopeProjectId"
		LEFT JOIN user_group_membership ugm ON ugm."groupId" = m."actorGroupId"
		WHERE m.scope = 'project' AND m."scopeOrgId" = @orgId AND m."scopeProjectId" = @projectId
			AND p."orgId" = @orgId AND p."deleteAfter" IS NULL
			AND (m."actorUserId"::text = ANY(@users) OR ugm."userId"::text = ANY(@users) OR m."actorGroupId"::text = ANY(@groups))`,
		pgx.NamedArgs{"orgId": orgID, "projectId": projectID, "users": userIDs, "groups": groupIDs})
	if err != nil {
		return nil, nil, errutil.DatabaseErr("Failed to verify project membership").WithErr(err)
	}
	var users, groups []string
	var direct, viaGroup, group *string
	_, err = pgx.ForEachRow(rows, []any{&direct, &viaGroup, &group}, func() error {
		for _, id := range []*string{direct, viaGroup} {
			if id != nil && slices.Contains(userIDs, *id) && !slices.Contains(users, *id) {
				users = append(users, *id)
			}
		}
		if group != nil && slices.Contains(groupIDs, *group) && !slices.Contains(groups, *group) {
			groups = append(groups, *group)
		}
		return nil
	})
	if err != nil {
		return nil, nil, errutil.DatabaseErr("Failed to verify project membership").WithErr(err)
	}
	return users, groups, nil
}
