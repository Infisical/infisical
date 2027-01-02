package server

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	mcpgatewayhandler "github.com/infisical/api/internal/domain/agentvault/mcpgateway/handler"
	mcpgatewaymodels "github.com/infisical/api/internal/domain/agentvault/mcpgateway/models"
	mcpgatewayservice "github.com/infisical/api/internal/domain/agentvault/mcpgateway/service"
	mcpgatewaystore "github.com/infisical/api/internal/domain/agentvault/mcpgateway/store"
	telemetryservice "github.com/infisical/api/internal/domain/platform/telemetry/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var svc *mcpgatewayservice.Service
	RegisterDomain(Domain{
		Name: "agentvault/mcpgateway",
		Build: func(ctx context.Context, w *Wiring) error {
			conn := pgtx.PoolConn(w.Infra.DB)
			resourceAuth := agentVaultResourceAuth{w}
			cfg := w.Infra.Config
			svc = mcpgatewayservice.New(ctx, w.Logger, &mcpgatewayservice.Deps{
				Tx: pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) mcpgatewayservice.Stores {
					return mcpgatewayservice.Stores{Gateways: mcpgatewaystore.NewPostgres(c), Sessions: mcpgatewaystore.NewPostgresAppSessions(c)}
				}),
				Gateways:    mcpgatewaystore.NewPostgres(conn),
				Projects:    agentVaultMcpGatewayProjects{agentVaultProjects{db: w.Infra.DB}},
				Permission:  agentVaultMcpGatewayPermission{agentVaultProxyPermission{w.Services.Platform.Permission}},
				AuthMethods: resourceAuth,
				AuthMethodsTx: func(tx *pgtx.Tx) mcpgatewayservice.AuthMethodsTx {
					return agentVaultResourceAuthTx{resourceAuth.service().Within(tx)}
				},
				Instance: mcpgatewaymodels.Instance{
					SiteURL: cfg.SiteURL, MCPServerURL: cfg.MCPServerURL, ManagedEnabled: cfg.AgentVaultManagedMCPGatewayEnabled,
				},
			})
			return nil
		},
		Mount: func(w *Wiring) {
			handler := mcpgatewayhandler.New(w.Logger, svc, w.Services.Platform.AuditLog, Resolve[*telemetryservice.Service](w, telemetryServiceName))
			w.Router.Route("/api/v1/agent-vault/mcp-gateways", handler.Register)
		},
	})
}

// agentVaultMcpGatewayProjects finds the project of an MCP gateway the way agentVaultProjects finds a proxy's.
// TODO(port): agent-vault-core — move behind the Agent Vault project resolver once it is ported.
type agentVaultMcpGatewayProjects struct{ agentVaultProjects }

func (p agentVaultMcpGatewayProjects) ProjectOfMcpGateway(ctx context.Context, orgID string, gatewayID uuid.UUID) (string, error) {
	var id string
	err := p.db.Primary().QueryRow(ctx, `SELECT pr.id FROM agent_vault_proxies p JOIN projects pr ON pr.id = p."projectId"
		WHERE p.id = @gatewayId AND p.type = 'mcp-gateway' AND pr."orgId" = @orgId AND pr.type = @type AND pr."deleteAfter" IS NULL`,
		pgx.NamedArgs{"gatewayId": gatewayID, "orgId": orgID, "type": agentVaultProjectType}).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", errutil.DatabaseErr("Failed to find the MCP gateway").WithErrf("agentVaultMcpGatewayProjects.ProjectOfMcpGateway: %w", err)
	}
	return id, nil
}

// agentVaultMcpGatewayPermission: MCP gateways share the proxies' permission subject and actions.
// TODO(port): agent-vault-core — see agentVaultProxyPermission.
type agentVaultMcpGatewayPermission struct{ proxies agentVaultProxyPermission }

func (p agentVaultMcpGatewayPermission) McpGatewayActions(ctx context.Context, actor *auth.Identity, projectID string) (mcpgatewayservice.Actions, error) {
	proxyActions, err := p.proxies.ProxyActions(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	actions := mcpgatewayservice.Actions{}
	for action, allowed := range proxyActions {
		actions[mcpgatewayservice.Action(action)] = allowed
	}
	return actions, nil
}
