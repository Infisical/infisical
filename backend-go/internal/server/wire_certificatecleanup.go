package server

import (
	"context"

	cchandler "github.com/infisical/api/internal/domain/certificates/certificatecleanup/handler"
	ccservice "github.com/infisical/api/internal/domain/certificates/certificatecleanup/service"
	ccstore "github.com/infisical/api/internal/domain/certificates/certificatecleanup/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *cchandler.Handler
	RegisterDomain(Domain{
		Name: "certificates/certificatecleanup",
		Build: func(ctx context.Context, w *Wiring) error {
			svc := ccservice.New(ctx, w.Logger, &ccservice.Deps{
				Store: ccstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Tx: pgtx.NewRunner(w.Infra.DB, func(conn pgtx.Conn) ccservice.Stores {
					return ccservice.Stores{Configs: ccstore.NewPostgres(conn)}
				}),
				Roles: certManagerRoles{w.Services.Platform.Permission},
			})
			handler = cchandler.New(svc, certManagerProjects{w}, projectAudit{w.Services.Platform.AuditLog})
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/cert-manager", handler.Register)
		},
	})
}

type certManagerRoles struct{ permission *permission.Service }

func (r certManagerRoles) IsProjectAdmin(ctx context.Context, actor *auth.Identity, projectID string) (bool, error) {
	result, err := r.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeCertificateManager,
	})
	if err != nil {
		return false, err
	}
	return result.HasRole("admin"), nil
}
