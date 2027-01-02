package server

import (
	"context"

	"github.com/google/uuid"

	pamprojecthandler "github.com/infisical/api/internal/domain/pam/project/handler"
	pamprojectservice "github.com/infisical/api/internal/domain/pam/project/service"
	pamprojectstore "github.com/infisical/api/internal/domain/pam/project/store"
	license "github.com/infisical/api/internal/domain/platform/license/models"
	licenses "github.com/infisical/api/internal/domain/platform/license/service"
	projectmodels "github.com/infisical/api/internal/domain/platform/projects/models"
	projectsservice "github.com/infisical/api/internal/domain/platform/projects/service"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// ProvidedPamProject is the *pamprojectservice.Service every /api/v1/pam route resolves its project with.
const ProvidedPamProject = "pam/project"

func init() {
	var handler *pamprojecthandler.Handler
	RegisterDomain(Domain{
		Name: "pam/project",
		Build: func(_ context.Context, w *Wiring) error {
			svc := pamprojectservice.New(&pamprojectservice.Deps{
				Tx: pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) pamprojectservice.Stores {
					return pamprojectservice.Stores{Bootstrap: pamprojectstore.NewPostgres(c)}
				}),
				Projects: pamProjectAdapters{w},
				Cache:    w.Infra.KeyStore,
				Meter:    pamProjectAdapters{w},
				Logger:   w.Logger,
			})
			Provide(w, ProvidedPamProject, svc)
			handler = pamprojecthandler.New(svc)
			return nil
		},
		Mount: func(w *Wiring) { w.Router.Route("/api/v1/pam/project", handler.Register) },
	})
}

type pamProjectAdapters struct{ w *Wiring }

func (a pamProjectAdapters) InsertProject(ctx context.Context, tx *pgtx.Tx, in projectmodels.NewInput) (*projectmodels.Project, error) {
	return Resolve[*projectsservice.Service](a.w, ProvidedProjects).InsertProject(ctx, tx, in)
}

func (a pamProjectAdapters) PamIdentitiesChanged(ctx context.Context, orgID uuid.UUID) {
	Resolve[*licenses.Metering](a.w, licenseMeteringName).Emit(ctx, orgID.String(), license.MeterPamIdentities)
}
