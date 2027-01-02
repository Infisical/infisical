// Package handler declares the Agent Vault proxy admin routes under /api/v1/agent-vault/proxies.
// Spec: backend/src/ee/routes/v1/agent-vault-routers/agent-vault-proxy-router.ts.
package handler

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/agentvault/proxy/models"
	"github.com/infisical/api/internal/domain/agentvault/proxy/service"
	"github.com/infisical/api/internal/domain/agentvault/proxy/store"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type Audit interface {
	RecordOrFail(context.Context, *auth.Identity, *audit.RecordInput) error
}

type Handler struct {
	logger *slog.Logger
	svc    *service.Service
	audit  Audit
}

func New(logger *slog.Logger, svc *service.Service, audits Audit) *Handler {
	return &Handler{logger: logger, svc: svc, audit: audits}
}

type memberView struct {
	ID                uuid.UUID  `json:"id"`
	Name              string     `json:"name"`
	Description       *string    `json:"description"`
	Heartbeat         *time.Time `json:"heartbeat"`
	IsHealthy         bool       `json:"isHealthy"`
	RootCaFingerprint *string    `json:"rootCaFingerprint"`
	RootCaExpiresAt   *time.Time `json:"rootCaExpiresAt"`
}

type adminView struct {
	memberView
	TrafficPolicy models.TrafficPolicy `json:"trafficPolicy"`
	AllowedHosts  *string              `json:"allowedHosts"`
	PollInterval  int                  `json:"pollInterval"`
	CreatedAt     time.Time            `json:"createdAt"`
}

func toMemberView(p *models.Proxy, now time.Time) memberView {
	return memberView{
		ID: p.ID(), Name: p.Name(), Description: p.Description(), Heartbeat: p.Heartbeat(), IsHealthy: p.IsHealthy(now),
		RootCaFingerprint: p.RootCaFingerprint(), RootCaExpiresAt: p.RootCaExpiresAt(),
	}
}

func toAdminView(p *models.Proxy) adminView {
	return adminView{
		memberView: toMemberView(p, time.Now()), TrafficPolicy: p.TrafficPolicyView(), AllowedHosts: p.AllowedHosts(),
		PollInterval: p.PollInterval(), CreatedAt: p.CreatedAt(),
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
	Proxies    []any `json:"proxies"`
	TotalCount int   `json:"totalCount"`
}

type byIDReq struct {
	ProxyID string `path:"proxyId" validate:"uuid"`
}

type caRes struct {
	Ca struct {
		Certificate string    `json:"certificate"`
		Fingerprint string    `json:"fingerprint"`
		ExpiresAt   time.Time `json:"expiresAt"`
	} `json:"ca"`
}

type createReq struct {
	Body struct {
		ProjectID     *string `json:"projectId"`
		Name          string  `json:"name"`
		Description   *string `json:"description"`
		TrafficPolicy *string `json:"trafficPolicy" enum:"any-host,service-hosts,bundle-hosts"`
		AllowedHosts  *string `json:"allowedHosts"`
		PollInterval  *int    `json:"pollInterval" validate:"omitempty,min=10,max=300"`
	}
}

type withTokenRes struct {
	Proxy      adminView `json:"proxy"`
	ProxyToken string    `json:"proxyToken"`
}

type updateReq struct {
	ProxyID string `path:"proxyId" validate:"uuid"`
	Body    struct {
		Name          *string        `json:"name"`
		Description   nullableString `json:"description"`
		TrafficPolicy *string        `json:"trafficPolicy" enum:"any-host,service-hosts,bundle-hosts"`
		AllowedHosts  nullableString `json:"allowedHosts"`
		PollInterval  *int           `json:"pollInterval" validate:"omitempty,min=10,max=300"`
	}
}

type proxyRes struct {
	Proxy adminView `json:"proxy"`
}

type deletedProxy struct {
	ID   uuid.UUID `json:"id"`
	Name string    `json:"name"`
}

type deleteRes struct {
	Proxy deletedProxy `json:"proxy"`
}

var tags = []string{"Agent Vault"}

func (h *Handler) Register(r *route.Router) {
	readAuth := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	writeAuth := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)

	route.Register(r, route.Route[listReq, listRes]{
		Method: http.MethodGet, Path: "/", OperationID: "listAgentVaultProxies", Tags: tags,
		RateLimit: route.ReadLimit, Auth: readAuth, Validate: validateList, Handler: h.list,
	})
	route.Register(r, route.Route[byIDReq, caRes]{
		Method: http.MethodGet, Path: "/{proxyId}/ca", OperationID: "getAgentVaultProxyCa", Tags: tags,
		RateLimit: route.ReadLimit, Auth: readAuth, Handler: h.getCa,
	})
	route.Register(r, route.Route[createReq, withTokenRes]{
		Method: http.MethodPost, Path: "/", OperationID: "createAgentVaultProxy", Tags: tags,
		RateLimit: route.WriteLimit, Auth: writeAuth, Validate: validateCreate, Handler: h.create,
	})
	route.Register(r, route.Route[updateReq, proxyRes]{
		Method: http.MethodPatch, Path: "/{proxyId}", OperationID: "updateAgentVaultProxy", Tags: tags,
		RateLimit: route.WriteLimit, Auth: writeAuth, Validate: validateUpdate, Handler: h.update,
	})
	route.Register(r, route.Route[byIDReq, deleteRes]{
		Method: http.MethodDelete, Path: "/{proxyId}", OperationID: "deleteAgentVaultProxy", Tags: tags,
		RateLimit: route.WriteLimit, Auth: writeAuth, Handler: h.delete,
	})
	route.Register(r, route.Route[byIDReq, withTokenRes]{
		Method: http.MethodPost, Path: "/{proxyId}/token-auth/proxy-token", OperationID: "rotateAgentVaultProxyToken", Tags: tags,
		RateLimit: route.WriteLimit, Auth: writeAuth, Handler: h.rotate,
	})
	route.Register(r, route.Route[byIDReq, proxyRes]{
		Method: http.MethodPost, Path: "/{proxyId}/revoke", OperationID: "revokeAgentVaultProxyAccess", Tags: tags,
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

func validateList(_ context.Context, req *listReq) error {
	var err error
	if req.ProjectID, err = normalizeProjectID(req.ProjectID); err != nil {
		return err
	}
	if req.Search != nil {
		search, err := models.ValidateSearch(*req.Search)
		if err != nil {
			return err
		}
		req.Search = &search
	}
	return nil
}

func validateTrafficPolicy(raw *string) error {
	if raw == nil {
		return nil
	}
	switch models.TrafficPolicy(*raw) {
	case models.TrafficPolicyAnyHost, models.TrafficPolicyServiceHosts, models.TrafficPolicyBundleHosts:
		return nil
	}
	return errutil.Invalid("Invalid enum value. Expected 'any-host' | 'service-hosts' | 'bundle-hosts', received '"+*raw+"'", "trafficPolicy")
}

func validateCreate(_ context.Context, req *createReq) error {
	b := &req.Body
	var err error
	if b.ProjectID, err = normalizeProjectID(b.ProjectID); err != nil {
		return err
	}
	if b.Name, err = models.NormalizeName(b.Name); err != nil {
		return err
	}
	if b.Description, err = models.NormalizeDescription(b.Description); err != nil {
		return err
	}
	if err := validateTrafficPolicy(b.TrafficPolicy); err != nil {
		return err
	}
	b.AllowedHosts, err = models.NormalizeAllowedHosts(b.AllowedHosts)
	return err
}

func validateUpdate(_ context.Context, req *updateReq) error {
	b := &req.Body
	if b.Name != nil {
		name, err := models.NormalizeName(*b.Name)
		if err != nil {
			return err
		}
		b.Name = &name
	}
	if b.Description.Set && b.Description.Value != nil {
		description, err := models.NormalizeDescription(b.Description.Value)
		if err != nil {
			return err
		}
		b.Description.Value = description
	}
	if err := validateTrafficPolicy(b.TrafficPolicy); err != nil {
		return err
	}
	if b.AllowedHosts.Set && b.AllowedHosts.Value != nil {
		hosts, err := models.NormalizeAllowedHosts(b.AllowedHosts.Value)
		if err != nil {
			return err
		}
		b.AllowedHosts.Value = hosts
	}
	if b.Name == nil && !b.Description.Set && b.TrafficPolicy == nil && !b.AllowedHosts.Set && b.PollInterval == nil {
		return errutil.Invalid("Provide at least one setting to update")
	}
	return nil
}

// assertProjectIDIn refuses a projectId sent where the route does not read it: it would otherwise be ignored and
// the request would act on the fallback project.
func assertProjectIDInBody(ctx context.Context) error {
	if r := route.Request(ctx); r != nil && r.URL.Query().Has("projectId") {
		return errutil.BadRequest("This route reads projectId from the request body")
	}
	return nil
}

func parseProxyID(raw string) uuid.UUID { return uuid.MustParse(raw) }

func (h *Handler) list(ctx context.Context, req *listReq) (*listRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	in := service.ListInput{
		ProjectID: req.ProjectID, OrderBy: store.OrderBy(req.OrderBy), Descending: req.OrderDirection == "desc",
		Limit: req.Limit, Offset: req.Offset,
	}
	if req.Search != nil {
		in.Search = *req.Search
	}
	result, err := h.svc.List(ctx, actor, in)
	if err != nil {
		return nil, err
	}
	now := time.Now()
	proxies := make([]any, len(result.Proxies))
	for i, p := range result.Proxies {
		if result.ShowsSettings {
			proxies[i] = toAdminView(p)
		} else {
			proxies[i] = toMemberView(p, now)
		}
	}
	return &listRes{Proxies: proxies, TotalCount: result.Total}, nil
}

func (h *Handler) getCa(ctx context.Context, req *byIDReq) (*caRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	_, ca, err := h.svc.GetCa(ctx, actor, parseProxyID(req.ProxyID))
	if err != nil {
		return nil, err
	}
	res := &caRes{}
	res.Ca.Certificate, res.Ca.Fingerprint, res.Ca.ExpiresAt = ca.Certificate, ca.Fingerprint, ca.ExpiresAt
	return res, nil
}

// recordBestEffort is for a response that is the only copy of a new token: the write already happened, so an
// audit failure is logged rather than failing the request.
func (h *Handler) recordBestEffort(ctx context.Context, actor *auth.Identity, p *models.Proxy, event audit.Event) {
	if err := h.audit.RecordOrFail(ctx, actor, &audit.RecordInput{ProjectID: p.ProjectID(), Event: event}); err != nil {
		h.logger.ErrorContext(ctx, "agentVaultProxy: failed to write the audit log", "proxyId", p.ID(), "event", event.Type, "error", err)
	}
}

func (h *Handler) record(ctx context.Context, actor *auth.Identity, p *models.Proxy, event audit.Event) error {
	return h.audit.RecordOrFail(ctx, actor, &audit.RecordInput{ProjectID: p.ProjectID(), Event: event})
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
	settings := models.Settings{AllowedHosts: b.AllowedHosts}
	if b.TrafficPolicy != nil {
		settings.TrafficPolicy = models.TrafficPolicy(*b.TrafficPolicy)
	}
	if b.PollInterval != nil {
		settings.PollInterval = *b.PollInterval
	}
	created, err := h.svc.Create(ctx, actor, service.CreateInput{
		ProjectID: b.ProjectID, Name: b.Name, Description: b.Description, Settings: settings,
	})
	if err != nil {
		return nil, err
	}
	h.recordBestEffort(ctx, actor, created.Proxy, audit.Event{Type: audit.EventTypeAgentVaultProxyRegister, Metadata: map[string]any{
		"proxyId": created.Proxy.ID().String(), "name": created.Proxy.Name(), "description": created.Proxy.Description(),
	}})
	return &withTokenRes{Proxy: toAdminView(created.Proxy), ProxyToken: created.Token}, nil
}

func (h *Handler) update(ctx context.Context, req *updateReq) (*proxyRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	b := req.Body
	update := models.Update{Name: b.Name, PollInterval: b.PollInterval}
	// The audit metadata echoes the request body, then names the proxy as it now stands.
	metadata := map[string]any{}
	if b.Description.Set {
		update.Description = &b.Description.Value
		metadata["description"] = b.Description.Value
	}
	if b.AllowedHosts.Set {
		update.AllowedHosts = &b.AllowedHosts.Value
		metadata["allowedHosts"] = b.AllowedHosts.Value
	}
	if b.TrafficPolicy != nil {
		policy := models.TrafficPolicy(*b.TrafficPolicy)
		update.TrafficPolicy = &policy
	}
	if b.PollInterval != nil {
		metadata["pollInterval"] = *b.PollInterval
	}
	updated, err := h.svc.Update(ctx, actor, parseProxyID(req.ProxyID), update)
	if err != nil {
		return nil, err
	}
	metadata["proxyId"] = updated.ID().String()
	metadata["name"] = updated.Name()
	if b.TrafficPolicy != nil {
		metadata["trafficPolicy"] = updated.TrafficPolicyView()
	}
	if err := h.record(ctx, actor, updated, audit.Event{Type: audit.EventTypeAgentVaultProxyUpdate, Metadata: metadata}); err != nil {
		return nil, err
	}
	return &proxyRes{Proxy: toAdminView(updated)}, nil
}

func (h *Handler) delete(ctx context.Context, req *byIDReq) (*deleteRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	deleted, err := h.svc.Delete(ctx, actor, parseProxyID(req.ProxyID))
	if err != nil {
		return nil, err
	}
	if err := h.record(ctx, actor, deleted, audit.Event{Type: audit.EventTypeAgentVaultProxyDelete, Metadata: map[string]any{
		"proxyId": deleted.ID().String(), "name": deleted.Name(),
	}}); err != nil {
		return nil, err
	}
	return &deleteRes{Proxy: deletedProxy{ID: deleted.ID(), Name: deleted.Name()}}, nil
}

func (h *Handler) rotate(ctx context.Context, req *byIDReq) (*withTokenRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	rotated, err := h.svc.RotateToken(ctx, actor, parseProxyID(req.ProxyID))
	if err != nil {
		return nil, err
	}
	h.recordBestEffort(ctx, actor, rotated.Proxy, audit.Event{Type: audit.EventTypeAgentVaultProxyTokenRotate, Metadata: map[string]any{
		"proxyId": rotated.Proxy.ID().String(), "name": rotated.Proxy.Name(),
	}})
	return &withTokenRes{Proxy: toAdminView(rotated.Proxy), ProxyToken: rotated.Token}, nil
}

func (h *Handler) revoke(ctx context.Context, req *byIDReq) (*proxyRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	revoked, err := h.svc.RevokeAccess(ctx, actor, parseProxyID(req.ProxyID))
	if err != nil {
		return nil, err
	}
	if err := h.record(ctx, actor, revoked, audit.Event{Type: audit.EventTypeAgentVaultProxyRevoke, Metadata: map[string]any{
		"proxyId": revoked.ID().String(), "name": revoked.Name(),
	}}); err != nil {
		return nil, err
	}
	return &proxyRes{Proxy: toAdminView(revoked)}, nil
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
