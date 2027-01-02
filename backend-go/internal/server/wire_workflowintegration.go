package server

import (
	"context"

	workflowhandler "github.com/infisical/api/internal/domain/platform/workflowintegration/handler"
	workflowservice "github.com/infisical/api/internal/domain/platform/workflowintegration/service"
	workflowstore "github.com/infisical/api/internal/domain/platform/workflowintegration/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// WorkflowIntegrationServiceName resolves the lookups products use for an integration ID they
// store: Resolve[*workflowservice.Service].
const WorkflowIntegrationServiceName = "platform/workflow-integrations"

func init() {
	var handler *workflowhandler.Handler
	RegisterDomain(Domain{
		Name: WorkflowIntegrationServiceName,
		Build: func(_ context.Context, w *Wiring) error {
			svc := workflowservice.New(&workflowservice.Deps{
				Store:      workflowstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Permission: workflowOrgPermission{w.Services.Platform.Permission},
			})
			Provide(w, WorkflowIntegrationServiceName, svc)
			handler = workflowhandler.New(svc)
			return nil
		},
		Mount: func(w *Wiring) { w.Router.Route("/api/v1/workflow-integrations", handler.Register) },
	})
}

// workflowOrgPermission checks the organization Settings subject from the actor's organization roles.
// TODO(port): organizations. Replace with the organization permission service, which also resolves
// a sub-organization other than the actor's.
type workflowOrgPermission struct{ permission *permission.Service }

func (p workflowOrgPermission) AssertSettings(ctx context.Context, actor *auth.Identity, action workflowservice.SettingsAction, orgID string) error {
	if orgID != "" && orgID != actor.OrgID.String() {
		return errutil.Forbidden(
			"You are not a member of this organization with ID %s. Please assign this %s to the organization with the appropriate permissions, then try again.",
			orgID, actor.Actor)
	}
	return assertOrgRole(ctx, p.permission, actor, string(action), "settings")
}
