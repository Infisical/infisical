package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"time"

	"github.com/infisical/api/internal/domain/platform/gateway/models"
	"github.com/infisical/api/internal/domain/platform/gateway/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/ratelimit"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// CLIReleases reads the CLI releases the instance's update check last saw. It returns none when
// the check is off or the read fails.
type CLIReleases interface {
	List(ctx context.Context) []models.CLIRelease
}

// GatewayV2Handler serves /api/v2/gateways (gateway-v2-router.ts).
type GatewayV2Handler struct {
	svc      *service.GatewayService
	releases CLIReleases
	audit    AuditLog
}

func NewGatewayV2Handler(svc *service.GatewayService, releases CLIReleases, auditLog AuditLog) *GatewayV2Handler {
	return &GatewayV2Handler{svc: svc, releases: releases, audit: auditLog}
}

type gatewayRes struct {
	ID                   string          `json:"id"`
	IdentityID           *string         `json:"identityId"`
	RelayID              *string         `json:"relayId"`
	Name                 string          `json:"name"`
	CreatedAt            time.Time       `json:"createdAt"`
	UpdatedAt            time.Time       `json:"updatedAt"`
	Heartbeat            *time.Time      `json:"heartbeat"`
	DirectAddress        *string         `json:"directAddress"`
	DirectHeartbeat      *time.Time      `json:"directHeartbeat"`
	HeartbeatTTL         *int            `json:"heartbeatTTL"`
	Capabilities         json.RawMessage `json:"capabilities"`
	CLIVersion           *string         `json:"cliVersion" doc:"The CLI release the gateway last connected with."`
	CLIVersionReportedAt *time.Time      `json:"cliVersionReportedAt" doc:"When the gateway last reported its CLI release."`
}

func toGatewayRes(gateway *models.Gateway) gatewayRes {
	rec := gateway.Record()
	capabilities := rec.Capabilities
	if len(capabilities) == 0 {
		capabilities = json.RawMessage("null")
	}
	return gatewayRes{
		ID: rec.ID, IdentityID: rec.IdentityID, RelayID: rec.RelayID, Name: rec.Name,
		CreatedAt: rec.CreatedAt, UpdatedAt: rec.UpdatedAt,
		Heartbeat: rec.Heartbeat, DirectAddress: rec.DirectAddress, DirectHeartbeat: rec.DirectHeartbeat,
		HeartbeatTTL: rec.HeartbeatTTL, Capabilities: capabilities,
		CLIVersion: rec.CLIVersion, CLIVersionReportedAt: rec.CLIVersionReportedAt,
	}
}

type gatewayIdentityRes struct {
	Name string `json:"name"`
	ID   string `json:"id"`
}

type gatewayListItemRes struct {
	gatewayRes
	Identity                *gatewayIdentityRes `json:"identity"`
	ConnectedResourcesCount int                 `json:"connectedResourcesCount"`
	RecommendedCLIVersion   *string             `json:"recommendedCliVersion" doc:"The newest CLI release, when updating the gateway to it is recommended."`
}

type gatewayDynamicSecretRes struct {
	ID              string `json:"id"`
	Name            string `json:"name"`
	FolderID        string `json:"folderId"`
	ProjectID       string `json:"projectId"`
	ProjectName     string `json:"projectName"`
	EnvironmentSlug string `json:"environmentSlug"`
}

type connectedPamAccountRes struct {
	ID          string  `json:"id"`
	Name        string  `json:"name"`
	AccountType string  `json:"accountType"`
	FolderName  *string `json:"folderName"`
}

type connectedPamAccountTemplateRes struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Type string `json:"type"`
}

type gatewayConnectedResourcesRes struct {
	AppConnections      []connectedAppConnectionRes      `json:"appConnections"`
	DynamicSecrets      []gatewayDynamicSecretRes        `json:"dynamicSecrets"`
	KubernetesAuths     []connectedKubernetesAuthRes     `json:"kubernetesAuths"`
	PkiDiscoveryConfigs []connectedPkiDiscoveryConfigRes `json:"pkiDiscoveryConfigs"`
	PamAccounts         []connectedPamAccountRes         `json:"pamAccounts"`
	PamAccountTemplates []connectedPamAccountTemplateRes `json:"pamAccountTemplates"`
	IacProjects         []connectedIacProjectRes         `json:"iacProjects"`
}

func toGatewayConnectedResourcesRes(in *models.ConnectedResources) *gatewayConnectedResourcesRes {
	res := &gatewayConnectedResourcesRes{
		AppConnections:      make([]connectedAppConnectionRes, len(in.AppConnections)),
		DynamicSecrets:      make([]gatewayDynamicSecretRes, len(in.DynamicSecrets)),
		KubernetesAuths:     make([]connectedKubernetesAuthRes, len(in.KubernetesAuths)),
		PkiDiscoveryConfigs: make([]connectedPkiDiscoveryConfigRes, len(in.PkiDiscoveryConfigs)),
		PamAccounts:         make([]connectedPamAccountRes, len(in.PamAccounts)),
		PamAccountTemplates: make([]connectedPamAccountTemplateRes, len(in.PamAccountTemplates)),
		IacProjects:         make([]connectedIacProjectRes, len(in.IacProjects)),
	}
	for i, item := range in.AppConnections {
		res.AppConnections[i] = connectedAppConnectionRes(item)
	}
	for i, item := range in.DynamicSecrets {
		res.DynamicSecrets[i] = gatewayDynamicSecretRes{
			ID: item.ID, Name: item.Name, FolderID: item.FolderID,
			ProjectID: item.ProjectID, ProjectName: item.ProjectName, EnvironmentSlug: item.EnvironmentSlug,
		}
	}
	for i, item := range in.KubernetesAuths {
		res.KubernetesAuths[i] = connectedKubernetesAuthRes(item)
	}
	for i, item := range in.PkiDiscoveryConfigs {
		res.PkiDiscoveryConfigs[i] = connectedPkiDiscoveryConfigRes(item)
	}
	for i, item := range in.PamAccounts {
		res.PamAccounts[i] = connectedPamAccountRes(item)
	}
	for i, item := range in.PamAccountTemplates {
		res.PamAccountTemplates[i] = connectedPamAccountTemplateRes(item)
	}
	for i, item := range in.IacProjects {
		res.IacProjects[i] = connectedIacProjectRes(item)
	}
	return res
}

type registerGatewayReq struct {
	Body struct {
		RelayName     *string `json:"relayName"`
		DirectAddress *string `json:"directAddress"`
		Name          string  `json:"name"`
	}
}

type registerGatewayRes struct {
	GatewayID     string  `json:"gatewayId"`
	DirectAddress *string `json:"directAddress,omitempty"`
	RelayHost     *string `json:"relayHost,omitempty"`
	PKI           struct {
		ServerCertificate      string `json:"serverCertificate"`
		ServerPrivateKey       string `json:"serverPrivateKey"`
		ClientCertificateChain string `json:"clientCertificateChain"`
	} `json:"pki"`
	SSH *struct {
		ClientCertificate string `json:"clientCertificate"`
		ClientPrivateKey  string `json:"clientPrivateKey"`
		ServerCAPublicKey string `json:"serverCAPublicKey"`
	} `json:"ssh,omitempty"`
}

type reportMetricsReq struct {
	Body struct {
		ActiveChannels *int `json:"activeChannels" validate:"required,min=0,max=1000000"`
	}
}

type reportMetricsRes struct {
	GatewayID      string `json:"gatewayId"`
	ActiveChannels int    `json:"activeChannels"`
}

type heartbeatReq struct {
	Body json.RawMessage
}

type messageRes struct {
	Message string `json:"message"`
}

type gatewayIDReq struct {
	ID string `path:"id"`
}

type gatewayUUIDReq struct {
	ID string `path:"id" validate:"uuid"`
}

var (
	gatewayAgentAuth = route.Auth(auth.AuthModeIdentityAccessToken, auth.AuthModeGatewayAccessToken)
	gatewayReadAuth  = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
)

func (h *GatewayV2Handler) Register(r *route.Router) {
	route.Register(r, route.Route[registerGatewayReq, registerGatewayRes]{
		Method:      http.MethodPost,
		Path:        "/",
		OperationID: "registerGateway",
		Hidden:      true,
		RateLimit:   route.WriteLimit,
		Auth:        gatewayAgentAuth,
		Handler: func(context.Context, *registerGatewayReq) (*registerGatewayRes, error) {
			return nil, errutil.NotImplemented("Gateway registration is not available on this server yet")
		},
	})
	route.Register(r, route.Route[reportMetricsReq, reportMetricsRes]{
		Method:      http.MethodPost,
		Path:        "/metrics",
		OperationID: "gatewayMetricsReport",
		Hidden:      true,
		RateLimit:   ratelimit.GatewayMetricsReportLimit,
		Auth:        gatewayAgentAuth,
		Handler:     h.reportMetrics,
	})
	route.Register(r, route.Route[heartbeatReq, messageRes]{
		Method:      http.MethodPost,
		Path:        "/heartbeat",
		OperationID: "gatewayHeartbeat",
		Hidden:      true,
		RateLimit:   route.WriteLimit,
		Auth:        gatewayAgentAuth,
		Handler: func(context.Context, *heartbeatReq) (*messageRes, error) {
			return nil, errutil.NotImplemented("Gateway heartbeats are not available on this server yet")
		},
	})
	route.Register(r, route.Route[route.Empty, []gatewayListItemRes]{
		Method:      http.MethodGet,
		Path:        "/",
		OperationID: "listGateways",
		Hidden:      true,
		RateLimit:   route.ReadLimit,
		Auth:        gatewayReadAuth,
		Handler:     h.list,
	})
	route.Register(r, route.Route[route.Empty, route.Empty]{
		Method:      http.MethodGet,
		Path:        "/pam-session-key",
		OperationID: "getGatewayPamSessionKey",
		Hidden:      true,
		RateLimit:   route.ReadLimit,
		Auth:        gatewayAgentAuth,
		Handler: func(context.Context, *route.Empty) (*route.Empty, error) {
			return nil, errutil.NotImplemented("The gateway PAM session key is not available on this server yet")
		},
	})
	route.Register(r, route.Route[gatewayIDReq, gatewayRes]{
		Method:      http.MethodDelete,
		Path:        "/{id}",
		OperationID: "deleteGateway",
		Hidden:      true,
		RateLimit:   route.WriteLimit,
		Auth:        route.Auth(auth.AuthModeIdentityAccessToken, auth.AuthModeJWT),
		Handler:     h.delete,
	})
	route.Register(r, route.Route[gatewayIDReq, messageRes]{
		Method:      http.MethodPost,
		Path:        "/{id}/heartbeat",
		OperationID: "triggerGatewayHeartbeat",
		Hidden:      true,
		RateLimit:   route.WriteLimit,
		Auth:        route.Auth(auth.AuthModeJWT),
		Handler: func(context.Context, *gatewayIDReq) (*messageRes, error) {
			return nil, errutil.NotImplemented("Triggering a gateway heartbeat is not available on this server yet")
		},
	})
	route.Register(r, route.Route[gatewayUUIDReq, gatewayConnectedResourcesRes]{
		Method:      http.MethodGet,
		Path:        "/{id}/resources",
		OperationID: "getGatewayConnectedResources",
		Hidden:      true,
		RateLimit:   route.ReadLimit,
		Auth:        gatewayReadAuth,
		Handler:     h.connectedResources,
	})
}

func (h *GatewayV2Handler) reportMetrics(ctx context.Context, req *reportMetricsReq) (*reportMetricsRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	reported, err := h.svc.ReportMetrics(ctx, actor, *req.Body.ActiveChannels)
	if err != nil {
		return nil, err
	}
	return &reportMetricsRes{GatewayID: reported.GatewayID, ActiveChannels: reported.ActiveChannels}, nil
}

func (h *GatewayV2Handler) list(ctx context.Context, _ *route.Empty) (*[]gatewayListItemRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	gateways, err := h.svc.List(ctx, actor)
	if err != nil {
		return nil, err
	}
	releases := h.releases.List(ctx)
	now := time.Now()
	res := make([]gatewayListItemRes, len(gateways))
	for i, item := range gateways {
		res[i] = gatewayListItemRes{
			gatewayRes:              toGatewayRes(item.Gateway),
			ConnectedResourcesCount: item.ConnectedResourcesCount,
			RecommendedCLIVersion:   item.Gateway.RecommendedCLIVersion(releases, now),
		}
		if item.Identity != nil {
			res[i].Identity = &gatewayIdentityRes{Name: item.Identity.Name, ID: item.Identity.ID}
		}
	}
	return &res, nil
}

func (h *GatewayV2Handler) delete(ctx context.Context, req *gatewayIDReq) (*gatewayRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	gateway, err := h.svc.Delete(ctx, actor, req.ID)
	if err != nil {
		return nil, err
	}
	h.audit.Record(ctx, actor, &audit.RecordInput{Event: audit.Event{
		Type:     audit.EventTypeGatewayDelete,
		Metadata: audit.GatewayDeleteEventMetadata{GatewayID: gateway.ID(), Name: gateway.Name()},
	}})
	res := toGatewayRes(gateway)
	return &res, nil
}

func (h *GatewayV2Handler) connectedResources(ctx context.Context, req *gatewayUUIDReq) (*gatewayConnectedResourcesRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	resources, err := h.svc.ConnectedResources(ctx, actor, req.ID)
	if err != nil {
		return nil, err
	}
	return toGatewayConnectedResourcesRes(resources), nil
}
