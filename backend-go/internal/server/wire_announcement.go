package server

import (
	"context"
	"net/http"
	"os"

	"github.com/infisical/api/internal/domain/platform/announcement/handler"
	"github.com/infisical/api/internal/domain/platform/announcement/service"
	"github.com/infisical/api/internal/domain/platform/announcement/store"
	"github.com/infisical/api/internal/platform/egress"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var h *handler.Handler
	RegisterDomain(Domain{
		Name: "platform/announcement",
		Build: func(ctx context.Context, w *Wiring) error {
			cfg := w.Infra.Config
			client := egress.Policy{}.HTTPClient(service.ContentfulTimeout)
			client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
			svc := service.New(ctx, w.Logger, &service.Deps{
				// TODO(port): user-accounts — use its announcement preference interface when available.
				Users: store.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Cache: w.Infra.KeyStore, Bundle: os.DirFS("dist/announcement-assets"), Enabled: cfg.AnnouncementsEnabled,
				Contentful: service.NewContentful(client, cfg.ContentfulSpaceID, cfg.ContentfulEnvironment, cfg.ContentfulDeliveryToken),
			})
			h = handler.New(svc)
			return nil
		},
		Mount: func(w *Wiring) { w.Router.Route("/api/v1/announcement", h.Register) },
	})
}
