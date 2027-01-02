package server

import (
	mcp "github.com/infisical/api/internal/domain/platform/mcp/handler"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

func init() {
	RegisterDomain(Domain{
		Name: "legacy-integrations-migration/pending",
		Mount: func(w *Wiring) {
			w.Router.Route("/api/mcp", mcp.Register)
			w.Router.Route(auth.MCPResourceMetadataPath, func(r *route.Router) {
				mcp.RegisterResourceMetadata(r, mcp.ServerURLs{SiteURL: w.Infra.Config.SiteURL, MCPServerURL: w.Infra.Config.MCPServerURL})
			})
		},
	})
}
