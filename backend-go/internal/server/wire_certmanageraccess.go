package server

import (
	"context"

	cmahandler "github.com/infisical/api/internal/domain/certificates/certmanageraccess/handler"
	cmaservice "github.com/infisical/api/internal/domain/certificates/certmanageraccess/service"
	pmservice "github.com/infisical/api/internal/domain/platform/projectmanagement/service"
	"github.com/infisical/api/internal/platform/auth"
)

func init() {
	var h *cmahandler.Handler
	RegisterDomain(Domain{
		Name: "certificates/certmanageraccess",
		Build: func(ctx context.Context, w *Wiring) error {
			svc := cmaservice.New(ctx, w.Logger, &cmaservice.Deps{Roles: certManagerAccessRoles{w}})
			h = cmahandler.New(svc, certManagerProjects{w}, projectAudit{w.Services.Platform.AuditLog})
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/cert-manager", h.Register)
		},
	})
}

type certManagerAccessRoles struct{ w *Wiring }

func (r certManagerAccessRoles) management() *pmservice.Service {
	return Resolve[*pmservice.Service](r.w, ProvidedProjectManagement)
}

func (r certManagerAccessRoles) ListProjectRoles(ctx context.Context, actor *auth.Identity, projectID string) ([]pmservice.ListedRole, error) {
	return r.management().ListProjectRoles(ctx, actor, projectID)
}

func (r certManagerAccessRoles) GetProjectRoleBySlug(ctx context.Context, actor *auth.Identity, projectID, slug string) (pmservice.ListedRole, error) {
	return r.management().GetProjectRoleBySlug(ctx, actor, projectID, slug)
}
