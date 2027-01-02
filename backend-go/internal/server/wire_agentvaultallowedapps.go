package server

import (
	"context"
	"log/slog"
	"time"

	allowedappshandler "github.com/infisical/api/internal/domain/agentvault/allowedapps/handler"
	allowedappsservice "github.com/infisical/api/internal/domain/agentvault/allowedapps/service"
	allowedappsstore "github.com/infisical/api/internal/domain/agentvault/allowedapps/store"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *allowedappshandler.Handler
	RegisterDomain(Domain{
		Name: "agentvault/allowedapps",
		Build: func(ctx context.Context, w *Wiring) error {
			access := agentVaultAccess{w}
			svc := allowedappsservice.New(ctx, w.Logger, &allowedappsservice.Deps{
				Tx: pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) allowedappsservice.Stores {
					return allowedappsservice.Stores{Apps: allowedappsstore.NewPostgres(c)}
				}),
				Apps:        allowedappsstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Access:      access,
				Revocations: managedMcpRevocations{keys: w.Infra.KeyStore, logger: w.Logger},
			})
			handler = allowedappshandler.New(svc, access, w.Services.Platform.AuditLog)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/agent-vault/settings", handler.Register)
		},
	})
}

const managedMcpRevokedMarkerTTL = 5 * time.Minute

// managedMcpRevocations marks revoked app sessions for the managed MCP gateway (agent-vault-managed-mcp-revocation.ts).
// TODO(port): agent-vault-runtime — move next to the managed MCP gateway once it is ported.
type managedMcpRevocations struct {
	keys   keystore.KeyStore
	logger *slog.Logger
}

func (m managedMcpRevocations) MarkRevoked(ctx context.Context, sessionIDs []string) {
	for _, id := range sessionIDs {
		if err := m.keys.SetItemWithExpiry(ctx, "agent-vault-mcp-revoked:"+id, managedMcpRevokedMarkerTTL, "1"); err != nil {
			m.logger.WarnContext(ctx, "Failed to mark a revoked Agent Vault app session for the MCP gateway", "sessionId", id, "error", err)
		}
	}
}
