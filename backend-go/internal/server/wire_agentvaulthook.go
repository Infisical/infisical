package server

import (
	"context"

	agentvaultservice "github.com/infisical/api/internal/domain/agentvault/agentvault/service"
	agentvaultstore "github.com/infisical/api/internal/domain/agentvault/agentvault/store"
	hookhandler "github.com/infisical/api/internal/domain/agentvault/hook/handler"
	hookservice "github.com/infisical/api/internal/domain/agentvault/hook/service"
	hookstore "github.com/infisical/api/internal/domain/agentvault/hook/store"
	kmsservice "github.com/infisical/api/internal/domain/platform/kmscore/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *hookhandler.Handler
	RegisterDomain(Domain{
		Name: "agentvault/hook",
		Build: func(ctx context.Context, w *Wiring) error {
			access := agentVaultAccess{w}
			svc := hookservice.New(ctx, w.Logger, &hookservice.Deps{
				Tx: pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) hookservice.Stores {
					return hookservice.Stores{Hooks: hookstore.NewPostgres(c)}
				}),
				Hooks:   hookstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Access:  access,
				Ciphers: agentVaultProjectCiphers{w},
				License: gatewayLicense{w},
			})
			handler = hookhandler.New(svc, access, w.Services.Platform.AuditLog)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/agent-vault/hooks", handler.Register)
		},
	})
}

// agentVaultAccess resolves the Agent Vault foundation per call: it is built by its own wire file in an undefined order.
type agentVaultAccess struct{ w *Wiring }

func (a agentVaultAccess) svc() *agentvaultservice.Service {
	return Resolve[*agentvaultservice.Service](a.w, AgentVaultServiceName)
}

func (a agentVaultAccess) GetPermission(ctx context.Context, actor *auth.Identity, projectID string) (*agentvaultservice.Permission, error) {
	return a.svc().GetPermission(ctx, actor, projectID)
}

func (a agentVaultAccess) GetReachability(ctx context.Context, actor *auth.Identity, projectID string) (*agentvaultservice.Reachability, error) {
	return a.svc().GetReachability(ctx, actor, projectID)
}

func (a agentVaultAccess) ResolveProject(ctx context.Context, actor *auth.Identity, projectID, route string) (string, error) {
	return a.svc().ResolveProject(ctx, actor, projectID, route)
}

func (a agentVaultAccess) ResolveHookProject(ctx context.Context, actor *auth.Identity, hookID string) (string, error) {
	return a.svc().ResolveFromResource(ctx, actor, agentvaultstore.ResourceHook, hookID)
}

type agentVaultProjectCiphers struct{ w *Wiring }

func (c agentVaultProjectCiphers) ProjectCipher(ctx context.Context, projectID string) (hookservice.Cipher, error) {
	return Resolve[*kmsservice.DataKeys](c.w, KmsCoreDataKeys).ProjectCipher(ctx, projectID)
}
