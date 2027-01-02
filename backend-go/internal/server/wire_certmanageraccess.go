package server

import (
	"context"

	cmahandler "github.com/infisical/api/internal/domain/certificates/certmanageraccess/handler"
	cmaservice "github.com/infisical/api/internal/domain/certificates/certmanageraccess/service"
	groupmodels "github.com/infisical/api/internal/domain/platform/group/models"
	groupservice "github.com/infisical/api/internal/domain/platform/group/service"
	pmservice "github.com/infisical/api/internal/domain/platform/projectmanagement/service"
	"github.com/infisical/api/internal/platform/auth"
)

func init() {
	var h *cmahandler.Handler
	RegisterDomain(Domain{
		Name: "certificates/certmanageraccess",
		Build: func(ctx context.Context, w *Wiring) error {
			svc := cmaservice.New(ctx, w.Logger, &cmaservice.Deps{Roles: certManagerAccessRoles{w}, Groups: certManagerAccessGroups{w}})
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

type certManagerAccessGroups struct{ w *Wiring }

func (g certManagerAccessGroups) groups() *groupservice.Service {
	return Resolve[*groupservice.Service](g.w, "platform/group")
}

func (g certManagerAccessGroups) ListProjectMemberships(ctx context.Context, actor *auth.Identity, projectID string) ([]groupmodels.ProjectMembership, error) {
	return g.groups().ListProjectMemberships(ctx, actor, projectID)
}

func (g certManagerAccessGroups) GetProjectMembership(ctx context.Context, actor *auth.Identity, projectID, groupID string) (*groupmodels.ProjectMembership, error) {
	return g.groups().GetProjectMembership(ctx, actor, projectID, groupID)
}
