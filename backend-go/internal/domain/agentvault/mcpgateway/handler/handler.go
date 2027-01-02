// Package handler declares the Agent Vault MCP gateway admin routes under /api/v1/agent-vault/mcp-gateways.
// Spec: backend/src/ee/routes/v1/agent-vault-routers/agent-vault-mcp-gateway-router.ts.
package handler

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/agentvault/mcpgateway/models"
	"github.com/infisical/api/internal/domain/agentvault/mcpgateway/service"
	proxymodels "github.com/infisical/api/internal/domain/agentvault/proxy/models"
	proxystore "github.com/infisical/api/internal/domain/agentvault/proxy/store"
	telemetrymodels "github.com/infisical/api/internal/domain/platform/telemetry/models"
	telemetryservice "github.com/infisical/api/internal/domain/platform/telemetry/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type Audit interface {
	RecordOrFail(context.Context, *auth.Identity, *audit.RecordInput) error
}

type Telemetry interface {
	Record(context.Context, telemetryservice.Event)
}

type Handler struct {
	logger    *slog.Logger
	svc       *service.Service
	audit     Audit
	telemetry Telemetry
}

func New(logger *slog.Logger, svc *service.Service, audits Audit, telemetry Telemetry) *Handler {
	return &Handler{logger: logger, svc: svc, audit: audits, telemetry: telemetry}
}

type memberView struct {
	ID                uuid.UUID           `json:"id"`
	Name              string              `json:"name"`
	Hosting           proxymodels.Hosting `json:"hosting"`
	Enabled           bool                `json:"enabled"`
	IsAvailable       bool                `json:"isAvailable"`
	UnavailableReason *string             `json:"unavailableReason"`
	McpURL            *string             `json:"mcpUrl"`
	Heartbeat         *time.Time          `json:"heartbeat"`
	IsHealthy         bool                `json:"isHealthy"`
}

type adminView struct {
	memberView
	ProjectID    string    `json:"projectId"`
	Description  *string   `json:"description"`
	PublicURL    *string   `json:"publicUrl"`
	PollInterval int       `json:"pollInterval"`
	CreatedAt    time.Time `json:"createdAt"`
	UpdatedAt    time.Time `json:"updatedAt"`
}

func nonEmpty(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

func (h *Handler) toMemberView(g *models.Gateway, actor *auth.Identity) memberView {
	availability := g.Availability(h.svc.Instance(), service.OrgOf(actor), time.Now())
	return memberView{
		ID: g.ID(), Name: g.Name(), Hosting: g.Hosting(), Enabled: g.Enabled(),
		IsAvailable: availability.UnavailableReason == "", UnavailableReason: nonEmpty(availability.UnavailableReason),
		McpURL: nonEmpty(availability.McpURL), Heartbeat: g.Heartbeat(), IsHealthy: availability.IsHealthy,
	}
}

func (h *Handler) toAdminView(g *models.Gateway, actor *auth.Identity) adminView {
	return adminView{
		memberView: h.toMemberView(g, actor), ProjectID: g.ProjectID(), Description: g.Description(),
		PublicURL: g.PublicURL(), PollInterval: g.PollInterval(), CreatedAt: g.CreatedAt(), UpdatedAt: g.UpdatedAt(),
	}
}

type listReq struct {
	ProjectID      *string `query:"projectId"`
	OrderBy        string  `query:"orderBy" default:"createdAt" enum:"name,createdAt" validate:"oneof=name createdAt"`
	OrderDirection string  `query:"orderDirection" default:"desc" enum:"asc,desc" validate:"oneof=asc desc"`
	Search         *string `query:"search"`
	Limit          int     `query:"limit" default:"20" validate:"min=1,max=100"`
	Offset         int     `query:"offset" default:"0" validate:"min=0,max=10000"`
}

type listRes struct {
	McpGateways []any `json:"mcpGateways"`
	TotalCount  int   `json:"totalCount"`
}

type byIDReq struct {
	McpGatewayID string `path:"mcpGatewayId" validate:"uuid"`
}

type createReq struct {
	Body struct {
		ProjectID    *string `json:"projectId"`
		Name         string  `json:"name"`
		Description  *string `json:"description"`
		PublicURL    string  `json:"publicUrl"`
		PollInterval *int    `json:"pollInterval" validate:"omitempty,min=10,max=300"`
	}
}

type withTokenRes struct {
	McpGateway      adminView `json:"mcpGateway"`
	McpGatewayToken string    `json:"mcpGatewayToken"`
}

type updateReq struct {
	McpGatewayID string `path:"mcpGatewayId" validate:"uuid"`
	Body         struct {
		Name         *string        `json:"name"`
		Description  nullableString `json:"description"`
		PublicURL    *string        `json:"publicUrl"`
		PollInterval *int           `json:"pollInterval" validate:"omitempty,min=10,max=300"`
		Enabled      *bool          `json:"enabled"`
	}
}

type gatewayRes struct {
	McpGateway adminView `json:"mcpGateway"`
}

type deletedGateway struct {
	ID   uuid.UUID `json:"id"`
	Name string    `json:"name"`
}

type deleteRes struct {
	McpGateway deletedGateway `json:"mcpGateway"`
}

var tags = []string{"Agent Vault"}

func (h *Handler) Register(r *route.Router) {
	readAuth := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	writeAuth := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)

	route.Register(r, route.Route[listReq, listRes]{
		Method: http.MethodGet, Path: "/", OperationID: "listAgentVaultMcpGateways", Tags: tags,
		RateLimit: route.ReadLimit, Auth: readAuth, Validate: validateList, Handler: h.list,
	})
	route.Register(r, route.Route[createReq, withTokenRes]{
		Method: http.MethodPost, Path: "/", OperationID: "createAgentVaultMcpGateway", Tags: tags,
		RateLimit: route.WriteLimit, Auth: writeAuth, Validate: validateCreate, Handler: h.create,
	})
	route.Register(r, route.Route[updateReq, gatewayRes]{
		Method: http.MethodPatch, Path: "/{mcpGatewayId}", OperationID: "updateAgentVaultMcpGateway", Tags: tags,
		RateLimit: route.WriteLimit, Auth: writeAuth, Validate: validateUpdate, Handler: h.update,
	})
	route.Register(r, route.Route[byIDReq, deleteRes]{
		Method: http.MethodDelete, Path: "/{mcpGatewayId}", OperationID: "deleteAgentVaultMcpGateway", Tags: tags,
		RateLimit: route.WriteLimit, Auth: writeAuth, Handler: h.delete,
	})
	route.Register(r, route.Route[byIDReq, withTokenRes]{
		Method: http.MethodPost, Path: "/{mcpGatewayId}/token-auth/mcp-gateway-token", OperationID: "rotateAgentVaultMcpGatewayToken",
		Tags: tags, RateLimit: route.WriteLimit, Auth: writeAuth, Handler: h.rotate,
	})
	route.Register(r, route.Route[byIDReq, gatewayRes]{
		Method: http.MethodPost, Path: "/{mcpGatewayId}/revoke", OperationID: "revokeAgentVaultMcpGatewayAccess", Tags: tags,
		RateLimit: route.WriteLimit, Auth: writeAuth, Handler: h.revoke,
	})
}

// normalizeProjectID is AgentVaultProjectIdSchema: trimmed, lower-cased, 1 to 36 characters.
func normalizeProjectID(raw *string) (*string, error) {
	if raw == nil {
		return nil, nil
	}
	id := strings.ToLower(strings.TrimSpace(*raw))
	if id == "" {
		return nil, errutil.Invalid("String must contain at least 1 character(s)", "projectId")
	}
	if len(id) > 36 {
		return nil, errutil.Invalid("String must contain at most 36 character(s)", "projectId")
	}
	return &id, nil
}

// normalizePublicURL checks shape and length only; the service checks it is an https origin that isn't Infisical's.
func normalizePublicURL(raw string) (string, error) {
	publicURL := strings.TrimSpace(raw)
	if publicURL == "" {
		return "", errutil.Invalid("String must contain at least 1 character(s)", "publicUrl")
	}
	if len([]rune(publicURL)) > models.PublicURLMaxLength {
		return "", errutil.Invalid("String must contain at most 2048 character(s)", "publicUrl")
	}
	return publicURL, nil
}

func validateList(_ context.Context, req *listReq) error {
	var err error
	if req.ProjectID, err = normalizeProjectID(req.ProjectID); err != nil {
		return err
	}
	if req.Search != nil {
		search, err := proxymodels.ValidateSearch(*req.Search)
		if err != nil {
			return err
		}
		req.Search = &search
	}
	return nil
}

func validateCreate(_ context.Context, req *createReq) error {
	b := &req.Body
	var err error
	if b.ProjectID, err = normalizeProjectID(b.ProjectID); err != nil {
		return err
	}
	if b.Name, err = proxymodels.NormalizeName(b.Name); err != nil {
		return err
	}
	if b.Description, err = proxymodels.NormalizeDescription(b.Description); err != nil {
		return err
	}
	b.PublicURL, err = normalizePublicURL(b.PublicURL)
	return err
}

func validateUpdate(_ context.Context, req *updateReq) error {
	b := &req.Body
	if b.Name != nil {
		name, err := proxymodels.NormalizeName(*b.Name)
		if err != nil {
			return err
		}
		b.Name = &name
	}
	if b.Description.Set && b.Description.Value != nil {
		description, err := proxymodels.NormalizeDescription(b.Description.Value)
		if err != nil {
			return err
		}
		b.Description.Value = description
	}
	if b.PublicURL != nil {
		publicURL, err := normalizePublicURL(*b.PublicURL)
		if err != nil {
			return err
		}
		b.PublicURL = &publicURL
	}
	if b.Name == nil && !b.Description.Set && b.PublicURL == nil && b.PollInterval == nil && b.Enabled == nil {
		return errutil.Invalid("Provide at least one setting to update")
	}
	return nil
}

// assertProjectIDInBody refuses a projectId sent in the query of a route that reads it from the body: it would
// otherwise be ignored and the request would act on the fallback project.
func assertProjectIDInBody(ctx context.Context) error {
	if r := route.Request(ctx); r != nil && r.URL.Query().Has("projectId") {
		return errutil.BadRequest("This route reads projectId from the request body")
	}
	return nil
}

// recordTelemetry adds the properties every Agent Vault event carries, as emitAgentVaultTelemetry does.
func (h *Handler) recordTelemetry(ctx context.Context, actor *auth.Identity, name telemetrymodels.Event, properties map[string]any) {
	channel := actor.UserAgentType
	if channel == "" {
		channel = "other"
	}
	properties["orgId"] = actor.OrgID.String()
	properties["channel"] = channel
	properties["actorType"] = string(actor.Actor)
	h.telemetry.Record(ctx, telemetryservice.Event{
		Name: name, DistinctID: telemetryservice.DistinctID(actor), OrganizationID: actor.OrgID.String(), Properties: properties,
	})
}

func (h *Handler) record(ctx context.Context, actor *auth.Identity, projectID string, event audit.Event) error {
	return h.audit.RecordOrFail(ctx, actor, &audit.RecordInput{ProjectID: projectID, Event: event})
}

// recordBestEffort is for a response that is the only copy of a new token: the write already happened, so an audit
// failure is logged rather than failing the request.
func (h *Handler) recordBestEffort(ctx context.Context, actor *auth.Identity, g *models.Gateway, event audit.Event) {
	if err := h.record(ctx, actor, g.ProjectID(), event); err != nil {
		h.logger.ErrorContext(ctx, "agentVaultMcpGateway: failed to write the audit log", "mcpGatewayId", g.ID(), "event", event.Type, "error", err)
	}
}

func (h *Handler) list(ctx context.Context, req *listReq) (*listRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	in := service.ListInput{
		ProjectID: req.ProjectID, OrderBy: proxystore.OrderBy(req.OrderBy), Descending: req.OrderDirection == "desc",
		Limit: req.Limit, Offset: req.Offset,
	}
	if req.Search != nil {
		in.Search = *req.Search
	}
	result, err := h.svc.List(ctx, actor, in)
	if err != nil {
		return nil, err
	}
	gateways := make([]any, len(result.Gateways))
	for i, g := range result.Gateways {
		if result.ShowsSettings {
			gateways[i] = h.toAdminView(g, actor)
		} else {
			gateways[i] = h.toMemberView(g, actor)
		}
	}
	return &listRes{McpGateways: gateways, TotalCount: result.Total}, nil
}

func (h *Handler) create(ctx context.Context, req *createReq) (*withTokenRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	if err := assertProjectIDInBody(ctx); err != nil {
		return nil, err
	}
	b := req.Body
	in := service.CreateInput{ProjectID: b.ProjectID, Name: b.Name, Description: b.Description, PublicURL: b.PublicURL}
	if b.PollInterval != nil {
		in.PollInterval = *b.PollInterval
	}
	created, err := h.svc.Create(ctx, actor, in)
	if err != nil {
		return nil, err
	}
	g := created.Gateway
	h.recordBestEffort(ctx, actor, g, audit.Event{Type: audit.EventTypeAgentVaultMcpGatewayCreate, Metadata: audit.AgentVaultMcpGatewayCreateEventMetadata{
		McpGatewayID: g.ID().String(), Name: g.Name(), Description: g.Description(), PublicURL: *g.PublicURL(),
	}})
	h.recordTelemetry(ctx, actor, telemetrymodels.EventAgentVaultMcpGatewayCreated, map[string]any{"mcpGatewayId": g.ID().String()})
	return &withTokenRes{McpGateway: h.toAdminView(g, actor), McpGatewayToken: created.Token}, nil
}

func (h *Handler) update(ctx context.Context, req *updateReq) (*gatewayRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	b := req.Body
	in := service.UpdateInput{Name: b.Name, PublicURL: b.PublicURL, PollInterval: b.PollInterval, Enabled: b.Enabled}
	if b.Description.Set {
		in.Description = &b.Description.Value
	}
	updated, err := h.svc.Update(ctx, actor, uuid.MustParse(req.McpGatewayID), in)
	if err != nil {
		return nil, err
	}
	g := updated.Gateway
	// The name as it stands after the change, so a settings-only update still names it, and the URL as stored.
	metadata := map[string]any{"mcpGatewayId": g.ID().String(), "name": g.Name()}
	if b.Description.Set {
		metadata["description"] = b.Description.Value
	}
	if b.PublicURL != nil {
		metadata["publicUrl"] = *b.PublicURL
		if stored := g.PublicURL(); stored != nil {
			metadata["publicUrl"] = *stored
		}
	}
	if b.PollInterval != nil {
		metadata["pollInterval"] = *b.PollInterval
	}
	if b.Enabled != nil {
		metadata["enabled"] = *b.Enabled
	}
	if updated.DisconnectedAppSessionCount != nil {
		metadata["disconnectedAppSessionCount"] = *updated.DisconnectedAppSessionCount
	}
	if err := h.record(ctx, actor, g.ProjectID(), audit.Event{Type: audit.EventTypeAgentVaultMcpGatewayUpdate, Metadata: metadata}); err != nil {
		return nil, err
	}
	properties := map[string]any{"mcpGatewayId": g.ID().String(), "publicUrlChanged": b.PublicURL != nil}
	if b.Enabled != nil {
		properties["enabled"] = *b.Enabled
	}
	h.recordTelemetry(ctx, actor, telemetrymodels.EventAgentVaultMcpGatewayUpdated, properties)
	return &gatewayRes{McpGateway: h.toAdminView(g, actor)}, nil
}

func (h *Handler) delete(ctx context.Context, req *byIDReq) (*deleteRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	deleted, err := h.svc.Delete(ctx, actor, uuid.MustParse(req.McpGatewayID))
	if err != nil {
		return nil, err
	}
	g := deleted.Gateway
	if err := h.record(ctx, actor, g.ProjectID(), audit.Event{Type: audit.EventTypeAgentVaultMcpGatewayDelete, Metadata: audit.AgentVaultMcpGatewayDeleteEventMetadata{
		McpGatewayID: g.ID().String(), Name: g.Name(), DisconnectedAppSessionCount: deleted.DisconnectedAppSessionCount,
	}}); err != nil {
		return nil, err
	}
	h.recordTelemetry(ctx, actor, telemetrymodels.EventAgentVaultMcpGatewayDeleted, map[string]any{"mcpGatewayId": g.ID().String()})
	return &deleteRes{McpGateway: deletedGateway{ID: g.ID(), Name: g.Name()}}, nil
}

func (h *Handler) rotate(ctx context.Context, req *byIDReq) (*withTokenRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	rotated, err := h.svc.RotateToken(ctx, actor, uuid.MustParse(req.McpGatewayID))
	if err != nil {
		return nil, err
	}
	g := rotated.Gateway
	h.recordBestEffort(ctx, actor, g, audit.Event{Type: audit.EventTypeAgentVaultMcpGatewayTokenRotate, Metadata: audit.AgentVaultMcpGatewayTokenRotateEventMetadata{
		McpGatewayID: g.ID().String(), Name: g.Name(),
	}})
	h.recordTelemetry(ctx, actor, telemetrymodels.EventAgentVaultMcpGatewayTokenRotated, map[string]any{"mcpGatewayId": g.ID().String()})
	return &withTokenRes{McpGateway: h.toAdminView(g, actor), McpGatewayToken: rotated.Token}, nil
}

func (h *Handler) revoke(ctx context.Context, req *byIDReq) (*gatewayRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	g, err := h.svc.RevokeAccess(ctx, actor, uuid.MustParse(req.McpGatewayID))
	if err != nil {
		return nil, err
	}
	if err := h.record(ctx, actor, g.ProjectID(), audit.Event{Type: audit.EventTypeAgentVaultMcpGatewayRevoke, Metadata: audit.AgentVaultMcpGatewayRevokeEventMetadata{
		McpGatewayID: g.ID().String(), Name: g.Name(),
	}}); err != nil {
		return nil, err
	}
	h.recordTelemetry(ctx, actor, telemetrymodels.EventAgentVaultMcpGatewayAccessRevoked, map[string]any{"mcpGatewayId": g.ID().String()})
	return &gatewayRes{McpGateway: h.toAdminView(g, actor)}, nil
}

// nullableString tells an absent key (leave as is) from null (clear).
type nullableString struct {
	Set   bool
	Value *string
}

func (n *nullableString) UnmarshalJSON(raw []byte) error {
	n.Set = true
	if string(raw) == "null" {
		n.Value = nil
		return nil
	}
	var value string
	if err := json.Unmarshal(raw, &value); err != nil {
		return err
	}
	n.Value = &value
	return nil
}
