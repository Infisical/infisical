package server

import (
	"context"

	grouphandler "github.com/infisical/api/internal/domain/platform/group/handler"
	groupservice "github.com/infisical/api/internal/domain/platform/group/service"
	groupstore "github.com/infisical/api/internal/domain/platform/group/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const orgSubjectGroups = "groups"

// groupOrgPermission checks the Groups subject against the actor's organization grants.
// TODO(port): organizations — replace with the organization permission service once it is ported.
type groupOrgPermission struct{ permission *permission.Service }

func (p groupOrgPermission) AssertGroups(ctx context.Context, actor *auth.Identity, action groupservice.Action) error {
	return orgAuditLogRules(p).assert(ctx, actor, string(action), orgSubjectGroups)
}

func init() {
	var handler *grouphandler.Handler
	RegisterDomain(Domain{
		Name: "platform/group",
		Build: func(ctx context.Context, w *Wiring) error {
			svc := groupservice.New(ctx, w.Logger, &groupservice.Deps{
				Store:         groupstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				OrgPermission: groupOrgPermission{w.Services.Platform.Permission},
			})
			Provide(w, "platform/group", svc)
			handler = grouphandler.New(svc)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/groups", handler.Register)
			w.Router.Route("/api/v1/organization", handler.RegisterOrganization)
		},
	})
}
