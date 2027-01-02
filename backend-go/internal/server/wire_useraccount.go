package server

import (
	"context"
	"time"

	useraccounthandler "github.com/infisical/api/internal/domain/platform/useraccount/handler"
	"github.com/infisical/api/internal/domain/platform/useraccount/pylon"
	useraccountservice "github.com/infisical/api/internal/domain/platform/useraccount/service"
	useraccountstore "github.com/infisical/api/internal/domain/platform/useraccount/store"
	"github.com/infisical/api/internal/platform/egress"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const (
	UserAccountServiceName = "platform/useraccount"
	pylonRequestTimeout    = 10 * time.Second
)

func init() {
	var handler *useraccounthandler.Handler
	RegisterDomain(Domain{
		Name: UserAccountServiceName,
		Build: func(ctx context.Context, w *Wiring) error {
			svc := useraccountservice.New(ctx, w.Logger, &useraccountservice.Deps{
				Store:       useraccountstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Memberships: userAccountMemberships{conn: pgtx.PoolConn(w.Infra.DB)},
				MemberRead:  newUserAccountMemberRead(w.Services.Platform.Permission),
				Orgs:        userAccountOrgNames{conn: pgtx.PoolConn(w.Infra.DB)},
				Deletion:    userAccountDeletionFacts{conn: pgtx.PoolConn(w.Infra.DB)},
				SupportDesk: pylon.New(w.Infra.Config.PylonAPIKey, egress.Policy{}.HTTPClient(pylonRequestTimeout)),
			})
			Provide(w, UserAccountServiceName, svc)
			handler = useraccounthandler.New(svc)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/user", handler.RegisterV1)
			w.Router.Route("/api/v2/users", handler.RegisterV2)
			w.Router.Route("/api/v1/user-engagement", handler.RegisterEngagement)
		},
	})
}
