package server

import (
	"context"

	"github.com/google/uuid"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	pmhandler "github.com/infisical/api/internal/domain/platform/projectmanagement/handler"
	pmservice "github.com/infisical/api/internal/domain/platform/projectmanagement/service"
	tmplservice "github.com/infisical/api/internal/domain/platform/projecttemplate/service"
	tmplstore "github.com/infisical/api/internal/domain/platform/projecttemplate/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/limits"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var routes *pmhandler.TemplateRoutes
	RegisterDomain(Domain{
		Name: "platform/projecttemplate",
		Build: func(ctx context.Context, w *Wiring) error {
			svc := tmplservice.New(ctx, w.Logger, &tmplservice.Deps{
				Store: tmplstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Tx: pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) tmplservice.Stores {
					return tmplservice.Stores{Templates: tmplstore.NewPostgres(c)}
				}),
				OrgPermission: templateOrgPermission{w},
				Plans:         templatePlans{w},
				IsBuiltInRole: pmservice.IsBuiltInRoleSlug,
			})
			Provide(w, "platform/projecttemplate", svc)
			routes = pmhandler.NewTemplateRoutes(svc, w.Services.Platform.AuditLog, projectTelemetry{w})
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/project-templates", func(r *route.Router) { routes.Register(r) })
		},
	})
}

type templateOrgPermission struct{ w *Wiring }

func (p templateOrgPermission) AssertProjectTemplates(ctx context.Context, actor *auth.Identity, orgID uuid.UUID, action string) error {
	if orgID != actor.OrgID {
		return errutil.Forbidden("Your token is scoped to organization with ID %s, but this resource belongs to a different organization.", actor.OrgID)
	}
	return assertProjectOrgAction(ctx, p.w, actor, action, "project-templates")
}

type templatePlans struct{ w *Wiring }

func (p templatePlans) Plan(ctx context.Context, orgID uuid.UUID) *licensemodels.Plan {
	return Resolve[*licenseservice.Service](p.w, licenseServiceName).GetPlan(ctx, orgID.String())
}

func (p templatePlans) Resources(ctx context.Context, orgID uuid.UUID) limits.Limits {
	license := Resolve[*licenseservice.Service](p.w, licenseServiceName)
	return limits.ForPlan(true, envResourceLimits{license.GetResourceLimits(ctx, orgID.String())})
}
