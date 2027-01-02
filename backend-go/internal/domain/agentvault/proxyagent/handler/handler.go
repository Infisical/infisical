// Package handler declares the routes a running proxy or MCP gateway calls with its own token, under
// /api/v1/agent-vault/proxy. Spec: backend/src/ee/routes/v1/agent-vault-routers/agent-vault-proxy-agent-router.ts.
package handler

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"strings"

	"github.com/google/uuid"

	proxymodels "github.com/infisical/api/internal/domain/agentvault/proxy/models"
	"github.com/infisical/api/internal/domain/agentvault/proxyagent/models"
	"github.com/infisical/api/internal/domain/agentvault/proxyagent/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/ratelimit"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type Handler struct {
	logger *slog.Logger
	svc    *service.Service
}

func New(logger *slog.Logger, svc *service.Service) *Handler {
	return &Handler{logger: logger, svc: svc}
}

type mcpConfig struct {
	PublicURL           string `json:"publicUrl"`
	AuthorizationServer string `json:"authorizationServer"`
}

type config struct {
	TrafficPolicy proxymodels.TrafficPolicy `json:"trafficPolicy"`
	AllowedHosts  *string                   `json:"allowedHosts"`
	PollInterval  int                       `json:"pollInterval"`
	Mcp           *mcpConfig                `json:"mcp"`
}

func toConfig(c models.Config) config {
	out := config{TrafficPolicy: c.TrafficPolicy, AllowedHosts: c.AllowedHosts, PollInterval: c.PollInterval}
	if c.Mcp != nil {
		out.Mcp = &mcpConfig{PublicURL: c.Mcp.PublicURL, AuthorizationServer: c.Mcp.AuthorizationServer}
	}
	return out
}

type rootCa struct {
	Certificate string `json:"certificate"`
	PrivateKey  string `json:"privateKey"`
}

type bootstrapReq struct {
	Body struct {
		ServedCaCertificate *string           `json:"servedCaCertificate"`
		Type                *proxymodels.Type `json:"type" enum:"proxy,mcp-gateway" validate:"omitempty,oneof=proxy mcp-gateway"`
	}
}

// bootstrapRes.RootCa is null for an MCP gateway and absent for a proxy serving its own CA.
type bootstrapRes struct {
	ProxyID uuid.UUID        `json:"proxyId"`
	Name    string           `json:"name"`
	Type    proxymodels.Type `json:"type"`
	Config  config           `json:"config"`
	RootCa  any              `json:"rootCa,omitempty"`
}

type heartbeatRes struct {
	Config config `json:"config"`
}

var tags = []string{"Agent Vault"}

func (h *Handler) Register(r *route.Router) {
	proxyAuth := route.Auth(auth.AuthModeAgentVaultProxyAccessToken)
	route.Register(r, route.Route[bootstrapReq, bootstrapRes]{
		Method: http.MethodPost, Path: "/bootstrap", OperationID: "bootstrapAgentVaultProxy", Tags: tags, Hidden: true,
		RateLimit: ratelimit.AgentVaultBootstrapLimit, Auth: proxyAuth, Validate: validateBootstrap, Handler: h.bootstrap,
	})
	route.Register(r, route.Route[route.Empty, heartbeatRes]{
		Method: http.MethodPost, Path: "/heartbeat", OperationID: "agentVaultProxyHeartbeat", Tags: tags, Hidden: true,
		RateLimit: ratelimit.AgentVaultHeartbeatLimit, Auth: proxyAuth, Handler: h.heartbeat,
	})
}

func validateBootstrap(_ context.Context, req *bootstrapReq) error {
	if req.Body.ServedCaCertificate == nil {
		return nil
	}
	served := strings.TrimSpace(*req.Body.ServedCaCertificate)
	if served == "" {
		return errutil.Invalid("String must contain at least 1 character(s)", "servedCaCertificate")
	}
	if len([]rune(served)) > models.MaxRootCaPEMLength {
		return errutil.Invalid("String must contain at most 16384 character(s)", "servedCaCertificate")
	}
	req.Body.ServedCaCertificate = &served
	return nil
}

func callerOf(ctx context.Context) (service.Caller, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return service.Caller{}, err
	}
	if actor.AuthMode != auth.AuthModeAgentVaultProxyAccessToken {
		return service.Caller{}, errutil.Unauthorized("A proxy token is required")
	}
	return service.Caller{ProxyID: actor.ActorID, TokenVersion: actor.TokenVersion}, nil
}

func (h *Handler) bootstrap(ctx context.Context, req *bootstrapReq) (*bootstrapRes, error) {
	caller, err := callerOf(ctx)
	if err != nil {
		return nil, err
	}
	started, err := h.svc.Bootstrap(ctx, caller, service.BootstrapInput{ServedCaCertificate: req.Body.ServedCaCertificate, Type: req.Body.Type})
	if err != nil {
		return nil, err
	}
	p := started.Proxy
	res := &bootstrapRes{ProxyID: p.ID(), Name: p.Name(), Type: p.Record().Type, Config: toConfig(started.Config)}
	switch {
	case p.Record().Type == proxymodels.TypeMcpGateway:
		res.RootCa = json.RawMessage("null")
	case started.RootCa != nil:
		res.RootCa = rootCa{Certificate: started.RootCa.Certificate, PrivateKey: started.RootCa.PrivateKey}
	}
	return res, nil
}

func (h *Handler) heartbeat(ctx context.Context, _ *route.Empty) (*heartbeatRes, error) {
	caller, err := callerOf(ctx)
	if err != nil {
		return nil, err
	}
	cfg, err := h.svc.Heartbeat(ctx, caller)
	if err != nil {
		return nil, err
	}
	return &heartbeatRes{Config: toConfig(cfg)}, nil
}
