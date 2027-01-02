// Package handler declares the Agent Vault session routes under /api/v1/agent-vault/sessions and the session-token
// routes under /api/v1/agent-vault/session.
// Spec: backend/src/ee/routes/v1/agent-vault-routers/agent-vault-session-router.ts and
// agent-vault-session-token-router.ts.
package handler

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/agentvault/session/models"
	"github.com/infisical/api/internal/domain/agentvault/session/service"
	telemetrymodels "github.com/infisical/api/internal/domain/platform/telemetry/models"
	telemetryservice "github.com/infisical/api/internal/domain/platform/telemetry/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/reqctx"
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

var (
	sessionTags = []string{"Agent Vault Sessions"}
	readAuth    = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
)

// RegisterSessions declares the routes mounted at /api/v1/agent-vault/sessions.
func (h *Handler) RegisterSessions(r *route.Router) {
	route.Register(r, route.Route[sessionReq, sessionRes]{
		Method: http.MethodPost, Path: "/{sessionId}/revoke", OperationID: "revokeAgentVaultSession",
		Description: "Revoke an Agent Vault session", Tags: sessionTags,
		RateLimit: route.WriteLimit, Auth: readAuth,
		Handler: h.revoke,
	})
}

// RegisterSessionToken declares the routes mounted at /api/v1/agent-vault/session. They authenticate with the
// session token alone, which the handler checks, so the route itself is public.
func (h *Handler) RegisterSessionToken(r *route.Router) {
	route.Register(r, route.Route[route.Empty, tokenRevokeRes]{
		Method: http.MethodPost, Path: "/revoke", OperationID: "revokeAgentVaultSessionByToken",
		Description: "Revoke the Agent Vault session that the token belongs to. Authenticate with the session token as `Authorization: Bearer agv_...`.",
		Tags:        sessionTags, RateLimit: route.WriteLimit,
		Handler: h.revokeWithToken,
	})
}

type sessionReq struct {
	SessionID uuid.UUID `path:"sessionId" doc:"The ID of the session."`
}

type sessionRes struct {
	Session sessionView `json:"session"`
}

func (h *Handler) revoke(ctx context.Context, req *sessionReq) (*sessionRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	projectID, err := h.svc.ResolveProject(ctx, actor, req.SessionID)
	if err != nil {
		return nil, err
	}
	revoked, err := h.svc.Revoke(ctx, actor, projectID, req.SessionID)
	if err != nil {
		return nil, err
	}
	if revoked.RevokedNow {
		s := revoked.Listing.Session
		source := string(s.Source())
		metadata := revokeAuditMetadata(s, revoked.Listing.AuditDescription())
		metadata.Source = &source
		metadata.Client = toClientAudit(s.Client())
		if err := h.audit.RecordOrFail(ctx, actor, &audit.RecordInput{ProjectID: projectID,
			Event: audit.Event{Type: audit.EventTypeAgentVaultSessionRevoke, Metadata: metadata}}); err != nil {
			return nil, err
		}
		h.recordTelemetry(ctx, actor, telemetrymodels.EventAgentVaultSessionRevoked, map[string]any{"sessionId": s.ID().String()})
	}
	return &sessionRes{Session: toSessionView(revoked.Listing, revoked.Metadata, time.Now())}, nil
}

type tokenRevokeRes struct {
	Session tokenRevokedView `json:"session"`
}

type tokenRevokedView struct {
	ID        uuid.UUID  `json:"id" doc:"The ID of the session."`
	RevokedAt *time.Time `json:"revokedAt"`
}

func (h *Handler) revokeWithToken(ctx context.Context, _ *route.Empty) (*tokenRevokeRes, error) {
	token, ok := models.ParseBearerToken(route.Request(ctx).Header.Get("Authorization"))
	if !ok {
		return nil, errutil.Unauthorized("Send an Agent Vault session token in the Authorization header, as 'Bearer agv_...'.")
	}
	revoked, err := h.svc.RevokeWithToken(ctx, token)
	if err != nil {
		return nil, err
	}
	s := revoked.Session
	if revoked.RevokedNow {
		orgID, err := uuid.Parse(revoked.OrgID)
		if err != nil {
			return nil, errutil.InternalServer("Failed to record the revoke").WithErrf("session.revokeWithToken: %w", err)
		}
		client := reqctx.ClientFrom(ctx)
		revokedWithToken := true
		metadata := revokeAuditMetadata(s, revoked.Audit)
		metadata.RevokedWithToken = &revokedWithToken
		recordedActor := ownerActor(s, revoked.OwnerUser)
		if err := h.audit.RecordOrFail(ctx, &auth.Identity{OrgID: orgID}, &audit.RecordInput{
			ProjectID: s.ProjectID(), Actor: &recordedActor,
			IPAddress: client.IP, UserAgent: client.UserAgent, UserAgentType: audit.GetUserAgentType(client.UserAgent),
			Event: audit.Event{Type: audit.EventTypeAgentVaultSessionRevoke, Metadata: metadata},
		}); err != nil {
			return nil, err
		}
	}
	return &tokenRevokeRes{Session: tokenRevokedView{ID: s.ID(), RevokedAt: s.RevokedAt()}}, nil
}

func revokeAuditMetadata(s *models.Session, d models.AuditDescription) *audit.AgentVaultSessionRevokeEventMetadata {
	return &audit.AgentVaultSessionRevokeEventMetadata{
		SessionID: s.ID().String(), Label: s.Label(), SessionOwner: d.SessionOwner, AccessBundleName: d.AccessBundleName,
		OnBehalfOfUserID: d.OnBehalfOfUserID, OnBehalfOfUserName: d.OnBehalfOfUserName, OnBehalfOfUserEmail: d.OnBehalfOfUserEmail,
	}
}

// ownerActor is who a token revoke is recorded as: the session's holder, since the token is its credential.
func ownerActor(s *models.Session, owner *service.OwnerUser) audit.Actor {
	if s.UserID() != nil && owner != nil {
		return audit.Actor{Type: audit.ActorTypeUser, Metadata: audit.UserActorMetadata{
			UserID: s.UserID().String(), Username: owner.Username, Email: owner.Email,
		}}
	}
	var identityID string
	if s.IdentityID() != nil {
		identityID = s.IdentityID().String()
	}
	return audit.Actor{Type: audit.ActorTypeIdentity, Metadata: audit.IdentityActorMetadata{IdentityID: identityID, Name: s.ActorName()}}
}

func toClientAudit(app *models.McpApp) *audit.AgentVaultSessionClientAudit {
	if app == nil {
		return nil
	}
	return &audit.AgentVaultSessionClientAudit{ID: app.ID, Name: app.Name, Host: app.Host, Key: (*string)(app.Key)}
}

type sessionView struct {
	ID         uuid.UUID       `json:"id" doc:"The ID of the session."`
	Label      *string         `json:"label"`
	Metadata   metadataView    `json:"metadata"`
	Actor      any             `json:"actor"`
	OnBehalfOf *onBehalfOfView `json:"onBehalfOf"`
	Source     models.Source   `json:"source" enum:"token,app"`
	Client     *clientView     `json:"client"`
	Status     models.Status   `json:"status" enum:"active,revoked,expired"`
	ExpiresAt  *time.Time      `json:"expiresAt"`
	RevokedAt  *time.Time      `json:"revokedAt"`
	CreatedAt  time.Time       `json:"createdAt"`
}

type userActorView struct {
	Type      models.MemberType `json:"type"`
	ID        *uuid.UUID        `json:"id"`
	Username  string            `json:"username"`
	Email     *string           `json:"email"`
	FirstName *string           `json:"firstName"`
	LastName  *string           `json:"lastName"`
}

type identityActorView struct {
	Type models.MemberType `json:"type"`
	ID   *uuid.UUID        `json:"id"`
	Name string            `json:"name"`
}

type onBehalfOfView = userActorView

type clientView struct {
	ID   string  `json:"id"`
	Name string  `json:"name"`
	Host *string `json:"host"`
	Key  *string `json:"key"`
}

// metadataView is an object whose keys keep the order they were sent in, as the TS response does.
type metadataView []models.MetadataEntry

func (m metadataView) MarshalJSON() ([]byte, error) {
	var buf bytes.Buffer
	buf.WriteByte('{')
	for i, e := range m {
		if i > 0 {
			buf.WriteByte(',')
		}
		key, err := json.Marshal(e.Key)
		if err != nil {
			return nil, err
		}
		value, err := json.Marshal(e.Value)
		if err != nil {
			return nil, err
		}
		buf.Write(key)
		buf.WriteByte(':')
		buf.Write(value)
	}
	buf.WriteByte('}')
	return buf.Bytes(), nil
}

func toUserView(p *models.Person) *userActorView {
	return &userActorView{Type: models.MemberTypeUser, ID: p.ID, Username: p.Username, Email: p.Email, FirstName: p.FirstName, LastName: p.LastName}
}

func toSessionView(l *models.Listing, metadata []models.MetadataEntry, now time.Time) sessionView {
	s := l.Session
	v := sessionView{
		ID: s.ID(), Label: s.Label(), Metadata: metadataView(metadata), Source: s.Source(), Status: s.Status(now),
		ExpiresAt: s.ExpiresAt(), RevokedAt: s.RevokedAt(), CreatedAt: s.CreatedAt(),
	}
	if l.Actor.Identity != nil {
		v.Actor = identityActorView{Type: models.MemberTypeMachineIdentity, ID: l.Actor.Identity.ID, Name: l.Actor.Identity.Name}
	} else {
		v.Actor = toUserView(l.Actor.User)
	}
	if l.OnBehalfOf != nil {
		v.OnBehalfOf = toUserView(l.OnBehalfOf)
	}
	if app := s.Client(); app != nil {
		v.Client = &clientView{ID: app.ID, Name: app.Name, Host: app.Host, Key: (*string)(app.Key)}
	}
	return v
}
