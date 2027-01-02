package server

import (
	"context"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	alertservice "github.com/infisical/api/internal/domain/platform/alerting/service"
	alertstore "github.com/infisical/api/internal/domain/platform/alerting/store"
	approvalsservice "github.com/infisical/api/internal/domain/platform/approvals/service"
	approvalstore "github.com/infisical/api/internal/domain/platform/approvals/store"
	projectstore "github.com/infisical/api/internal/domain/platform/projects/store"
	accesshandler "github.com/infisical/api/internal/domain/secretsmanager/accessapprovalpolicy/handler"
	accessmodels "github.com/infisical/api/internal/domain/secretsmanager/accessapprovalpolicy/models"
	accessservice "github.com/infisical/api/internal/domain/secretsmanager/accessapprovalpolicy/service"
	accessstore "github.com/infisical/api/internal/domain/secretsmanager/accessapprovalpolicy/store"
	policyservice "github.com/infisical/api/internal/domain/secretsmanager/secretchangepolicy/service"
	policystore "github.com/infisical/api/internal/domain/secretsmanager/secretchangepolicy/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var policies *accesshandler.Handler
	RegisterDomain(Domain{
		Name: "accessApprovalPolicies",
		Build: func(ctx context.Context, w *Wiring) error {
			conn := pgtx.PoolConn(w.Infra.DB)
			svc := accessservice.New(ctx, w.Logger, &accessservice.Deps{
				Policies: accessstore.NewPostgres(conn),
				Tx: pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) accessservice.Stores {
					return accessservice.Stores{Policies: accessstore.NewPostgres(c), Approvals: approvalstore.NewPolicyStore(c),
						Counts: policystore.NewPostgres(c)}
				}),
				Lifecycle:    accessPolicyLifecycle{w: w, policies: pgtx.NewRunner(w.Infra.DB, approvalstore.NewPolicyStore)},
				Privileges:   grantPrivileges{pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) pgtx.Conn { return c })},
				Alerts:       accessPolicyAlerts{w},
				PendingSteps: pendingSteps{pgtx.NewRunner(w.Infra.DB, newPendingStepStores)},
				Permissions:  accessPolicyPermissions{secretApprovalPermissions{w.Services.Platform.Permission}},
				Projects:     accessPolicyProjects{projectstore.NewPostgres(conn)},
				Environments: accessPolicyEnvironments{conn},
				Plans:        secretChangePlans{w},
				Users:        approverUsers{conn},
				Groups:       orgGroups{conn},
				Members:      projectSubjects{conn},
				Limits:       approvalPolicyLimits{w},
			})
			policies = accesshandler.New(svc, webhookTelemetry{w})
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/access-approvals/policies", func(r *route.Router) { policies.Register(r) })
		},
	})
}

type accessPolicyPermissions struct{ inner secretApprovalPermissions }

func (p accessPolicyPermissions) Resolve(ctx context.Context, actor *auth.Identity, projectID string) (accessservice.Checker, error) {
	checker, err := p.inner.Resolve(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	return accessPolicyChecker{checker.(secretApprovalChecker)}, nil
}

type accessPolicyChecker struct{ inner secretApprovalChecker }

func (c accessPolicyChecker) Assert(action accessservice.Action) error {
	return c.inner.Assert(policyservice.Action(action))
}

type accessPolicyProjects struct{ store projectstore.Store }

func (p accessPolicyProjects) FindBySlug(ctx context.Context, orgID uuid.UUID, slug string) (*accessservice.Project, error) {
	project, err := p.store.FindBySlug(ctx, orgID, slug)
	if err != nil || project == nil {
		return nil, err
	}
	return &accessservice.Project{ID: project.ID(), OrgID: project.OrgID().String()}, nil
}

// accessPolicyEnvironments reads project_environments directly, as the TS projectEnvDAL.find does.
// TODO(port): projects — use the project environment store once it can find by several slugs.
type accessPolicyEnvironments struct{ conn pgtx.Conn }

func (e accessPolicyEnvironments) FindBySlugs(ctx context.Context, projectID string, slugs []string) ([]accessmodels.Environment, error) {
	rows, err := e.conn.Reader(pgtx.Replica).Query(ctx, `SELECT id, name, slug FROM project_environments
		WHERE "projectId" = @projectId AND slug = ANY(@slugs) ORDER BY position`, pgx.NamedArgs{"projectId": projectID, "slugs": slugs})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find project environments").WithErr(err)
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (accessmodels.Environment, error) {
		var env accessmodels.Environment
		return env, row.Scan(&env.ID, &env.Name, &env.Slug)
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find project environments").WithErr(err)
	}
	return out, nil
}

// orgGroups ports groupDAL.find({ $in: { id }, orgId }).
// TODO(port): groups — use the group store once it can find several groups of an org.
type orgGroups struct{ conn pgtx.Conn }

func (g orgGroups) IDsInOrg(ctx context.Context, orgID string, groupIDs []string) ([]string, error) {
	rows, err := g.conn.Reader(pgtx.Replica).Query(ctx, `SELECT id::text FROM groups WHERE "orgId" = @orgId AND id::text = ANY(@ids)`,
		pgx.NamedArgs{"orgId": orgID, "ids": groupIDs})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find groups").WithErr(err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find groups").WithErr(err)
	}
	return ids, nil
}

type accessPolicyLifecycle struct {
	w        *Wiring
	policies pgtx.Runner[approvalstore.PolicyStore]
}

func (l accessPolicyLifecycle) LockPolicy(ctx context.Context, tx *pgtx.Tx, policyID string) (bool, error) {
	return secretChangePolicyLifecycle{w: l.w, policies: l.policies}.LockPolicy(ctx, tx, policyID)
}

func (l accessPolicyLifecycle) DeletePolicy(ctx context.Context, tx *pgtx.Tx, policyID string, revokedByUserID *string) ([]string, error) {
	grants, err := Resolve[*approvalsservice.Service](l.w, "platform/approvals").DeletePolicyInTx(ctx, tx, policyID, revokedByUserID)
	if err != nil {
		return nil, err
	}
	ids := make([]string, len(grants))
	for i, g := range grants {
		ids[i] = g.ID()
	}
	return ids, nil
}

// grantPrivileges ports additionalPrivilegeDAL.delete({ $in: { grantId } }).
// TODO(port): additional-privileges — use its store once it can delete by grant.
type grantPrivileges struct{ tx pgtx.Runner[pgtx.Conn] }

func (g grantPrivileges) DeleteByGrantIDs(ctx context.Context, tx *pgtx.Tx, grantIDs []string) error {
	return g.tx.Within(tx).Run(ctx, func(ctx context.Context, c pgtx.Conn, _ *pgtx.Tx) error {
		if _, err := c.Writer().Exec(ctx, `DELETE FROM additional_privileges WHERE "grantId"::text = ANY(@ids)`, pgx.NamedArgs{"ids": grantIDs}); err != nil {
			return errutil.DatabaseErr("Failed to delete additional privileges").WithErr(err)
		}
		return nil
	})
}

// secretAccessPolicyResourceType is the alert resource type TS files secret access policy alerts under.
const secretAccessPolicyResourceType = "secret.access-policy"

type accessPolicyAlerts struct{ w *Wiring }

func (a accessPolicyAlerts) DeleteForPolicy(ctx context.Context, tx *pgtx.Tx, policyID string) error {
	_, err := Resolve[*alertservice.Service](a.w, AlertingServiceName).DeleteForResources(ctx, tx,
		alertstore.Selector{ResourceType: secretAccessPolicyResourceType, ResourceIDs: []string{policyID}})
	return err
}

type pendingStepStores struct {
	policies approvalstore.PolicyStore
	requests approvalstore.RequestStore
}

func newPendingStepStores(c pgtx.Conn) pendingStepStores {
	return pendingStepStores{policies: approvalstore.NewPolicyStore(c), requests: approvalstore.NewRequestStore(c)}
}

// pendingSteps ports approvalRequestService.within(tx).resnapshotPendingSteps.
// TODO(port): approvals — move into the approvals service once it exposes it.
type pendingSteps struct {
	tx pgtx.Runner[pendingStepStores]
}

func (p pendingSteps) Resnapshot(ctx context.Context, tx *pgtx.Tx, policyID string) error {
	return p.tx.Within(tx).Run(ctx, func(ctx context.Context, st pendingStepStores, _ *pgtx.Tx) error {
		policy, err := st.policies.FindByIDForUpdate(ctx, policyID)
		if err != nil || policy == nil {
			return err
		}
		pending, err := st.requests.ListPendingByPolicyForUpdate(ctx, policyID)
		if err != nil {
			return err
		}
		now := time.Now()
		for _, request := range pending {
			if err := request.ResnapshotSteps(policy.Steps(), now); err != nil {
				return err
			}
			if _, err := st.requests.Save(ctx, request); err != nil {
				return err
			}
		}
		return nil
	})
}
