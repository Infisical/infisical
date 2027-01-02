// Package handler exposes PAM sessions over HTTP.
// Spec: backend/src/ee/routes/v1/pam-routers/pam-session-router.ts.
package handler

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/pamsession/models"
	"github.com/infisical/api/internal/domain/pam/pamsession/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// Auditor records the session events the routes audit.
type Auditor interface {
	Record(ctx context.Context, actor *auth.Identity, in *audit.RecordInput)
}

type Handler struct {
	svc      *service.Service
	audit    Auditor
	activity ActivityExports
	tickets  WebAccessTickets
}

func New(svc *service.Service, auditor Auditor, activity ActivityExports, tickets WebAccessTickets) *Handler {
	return &Handler{svc: svc, audit: auditor, activity: activity, tickets: tickets}
}

// Session is the wire shape (SanitizedSessionSchema).
type Session struct {
	ID             uuid.UUID  `json:"id"`
	AccountID      *uuid.UUID `json:"accountId"`
	AccountType    string     `json:"accountType"`
	AccountName    string     `json:"accountName"`
	UserID         *uuid.UUID `json:"userId"`
	IdentityID     *uuid.UUID `json:"identityId"`
	ActorName      string     `json:"actorName"`
	ActorEmail     string     `json:"actorEmail"`
	ActorIP        string     `json:"actorIp"`
	ActorUserAgent string     `json:"actorUserAgent"`
	Status         string     `json:"status"`
	ExpiresAt      time.Time  `json:"expiresAt"`
	StartedAt      *time.Time `json:"startedAt"`
	EndedAt        *time.Time `json:"endedAt"`
	CreatedAt      time.Time  `json:"createdAt"`
	UpdatedAt      time.Time  `json:"updatedAt"`
	AccessMethod   *string    `json:"accessMethod"`
	Reason         *string    `json:"reason"`
	GatewayID      *uuid.UUID `json:"gatewayId"`
	ResourceName   *string    `json:"resourceName"`
	FolderName     *string    `json:"folderName"`
	SelectedHost   *string    `json:"selectedHost"`
}

// ListedSession adds the folder and gateway the list and detail reads join in.
type ListedSession struct {
	Session
	FolderID          *uuid.UUID `json:"folderId"`
	GatewayName       *string    `json:"gatewayName"`
	GatewayIdentityID *uuid.UUID `json:"gatewayIdentityId"`
}

func toSession(s *models.Session) Session {
	r := s.Record()
	return Session{
		ID: r.ID, AccountID: r.AccountID, AccountType: r.AccountType, AccountName: r.AccountName,
		UserID: r.UserID, IdentityID: r.IdentityID, ActorName: r.ActorName, ActorEmail: r.ActorEmail,
		ActorIP: r.ActorIP, ActorUserAgent: r.ActorUserAgent, Status: string(r.Status),
		ExpiresAt: r.ExpiresAt, StartedAt: r.StartedAt, EndedAt: r.EndedAt, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
		AccessMethod: r.AccessMethod, Reason: r.Reason, GatewayID: r.GatewayID, ResourceName: r.ResourceName,
		FolderName: r.FolderName, SelectedHost: r.SelectedHost,
	}
}

func toListed(l *models.Listed) ListedSession {
	return ListedSession{Session: toSession(l.Session), FolderID: l.FolderID, GatewayName: l.GatewayName, GatewayIdentityID: l.GatewayIdentityID}
}

type sessionAudit struct {
	SessionID   uuid.UUID  `json:"sessionId"`
	AccountID   *uuid.UUID `json:"accountId,omitempty"`
	AccountName string     `json:"accountName"`
}

func (h *Handler) record(ctx context.Context, actor *auth.Identity, event audit.EventType, s *models.Session) {
	r := s.Record()
	h.audit.Record(ctx, actor, &audit.RecordInput{
		ProjectID: r.ProjectID,
		Event:     audit.Event{Type: event, Metadata: sessionAudit{SessionID: r.ID, AccountID: r.AccountID, AccountName: r.AccountName}},
	})
}

type (
	listReq struct {
		Offset int     `query:"offset" default:"0" validate:"min=0" doc:"The offset to start from for pagination"`
		Limit  int     `query:"limit" default:"20" validate:"min=1,max=100" doc:"The number of records to return for pagination"`
		Search *string `query:"search" doc:"Search by account name, actor name, actor email, or folder name"`
		Status *string `query:"status" enum:"starting,active,ended,terminated" validate:"omitempty,oneof=starting active ended terminated" doc:"Filter by session status"`
	}
	listRes struct {
		Sessions   []ListedSession `json:"sessions"`
		TotalCount int             `json:"totalCount"`
	}
	sessionReq struct {
		SessionID string `path:"sessionId" validate:"uuid" doc:"The ID of the session"`
	}
	getRes struct {
		Session ListedSession `json:"session"`
	}
	recording struct {
		SessionKey     string    `json:"sessionKey"`
		UploadToken    string    `json:"uploadToken"`
		StorageBackend string    `json:"storageBackend"`
		ProjectID      string    `json:"projectId"`
		SessionID      uuid.UUID `json:"sessionId"`
	}
	credentialsRes struct {
		Credentials map[string]any `json:"credentials"`
		Recording   *recording     `json:"recording"`
		PolicyRules any            `json:"policyRules"`
	}
	messageRes struct {
		Message string `json:"message"`
	}
	terminateRes struct {
		Session Session `json:"session"`
	}
)

// Register mounts the routes; the caller supplies the /api/v1/pam/sessions prefix.
func (h *Handler) Register(r *route.Router) {
	tags := []string{"PAM Sessions"}
	user := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	h.registerRecording(r)

	route.Register(r, route.Route[listReq, listRes]{
		Method: http.MethodGet, Path: "/",
		OperationID: "listPamSessions", Description: "List PAM sessions", Tags: tags, RateLimit: route.ReadLimit, Auth: user,
		Handler: func(ctx context.Context, req *listReq) (*listRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			in := service.ListInput{Offset: req.Offset, Limit: req.Limit}
			if req.Search != nil {
				in.Search = strings.TrimSpace(*req.Search)
			}
			if req.Status != nil {
				status := models.Status(*req.Status)
				in.Status = &status
			}
			found, total, err := h.svc.List(ctx, actor, in)
			if err != nil {
				return nil, err
			}
			res := &listRes{Sessions: make([]ListedSession, len(found)), TotalCount: total}
			for i := range found {
				res.Sessions[i] = toListed(&found[i])
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[sessionReq, getRes]{
		Method: http.MethodGet, Path: "/{sessionId}",
		OperationID: "getPamSession", Description: "Get a PAM session by ID", Tags: tags, RateLimit: route.ReadLimit, Auth: user,
		Handler: func(ctx context.Context, req *sessionReq) (*getRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			found, err := h.svc.Get(ctx, actor, uuid.MustParse(req.SessionID))
			if err != nil {
				return nil, err
			}
			return &getRes{Session: toListed(found)}, nil
		},
	})

	route.Register(r, route.Route[sessionReq, credentialsRes]{
		Method: http.MethodGet, Path: "/{sessionId}/credentials",
		OperationID: "getPamSessionCredentials", Description: "Get connection credentials for a PAM session",
		Tags: tags, RateLimit: route.ReadLimit, Auth: route.Auth(auth.AuthModeGatewayAccessToken),
		Handler: func(ctx context.Context, req *sessionReq) (*credentialsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			fetched, err := h.svc.CredentialsForGateway(ctx, actor.ActorID, actor.OrgID, uuid.MustParse(req.SessionID))
			if err != nil {
				return nil, err
			}
			if fetched.Started {
				h.record(ctx, actor, audit.EventTypePamSessionStart, fetched.Session)
			}
			res := &credentialsRes{Credentials: fetched.Credentials, PolicyRules: fetched.PolicyRules}
			if rec := fetched.Recording; rec != nil {
				res.Recording = &recording{
					SessionKey: rec.SessionKey, UploadToken: rec.UploadToken, StorageBackend: string(rec.StorageBackend),
					ProjectID: rec.ProjectID, SessionID: rec.SessionID,
				}
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[sessionReq, messageRes]{
		Method: http.MethodPost, Path: "/{sessionId}/end",
		OperationID: "endPamSession", Description: "End a PAM session", Tags: tags, RateLimit: route.WriteLimit,
		Auth: route.Auth(auth.AuthModeGatewayAccessToken, auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Handler: func(ctx context.Context, req *sessionReq) (*messageRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			var ended *service.Ended
			if actor.AuthMode == auth.AuthModeGatewayAccessToken {
				ended, err = h.svc.EndFromGateway(ctx, actor.ActorID, uuid.MustParse(req.SessionID))
			} else {
				ended, err = h.svc.EndOwn(ctx, actor, uuid.MustParse(req.SessionID))
			}
			if err != nil {
				return nil, err
			}
			if !ended.AlreadyEnded {
				h.record(ctx, actor, audit.EventTypePamSessionEnd, ended.Session)
			}
			return &messageRes{Message: "Session ended"}, nil
		},
	})

	route.Register(r, route.Route[sessionReq, terminateRes]{
		Method: http.MethodPost, Path: "/{sessionId}/terminate",
		OperationID: "terminatePamSession", Description: "Terminate an active PAM session", Tags: tags, RateLimit: route.WriteLimit, Auth: user,
		Handler: func(ctx context.Context, req *sessionReq) (*terminateRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			terminated, err := h.svc.Terminate(ctx, actor, uuid.MustParse(req.SessionID))
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, audit.EventTypePamSessionTerminate, terminated)
			return &terminateRes{Session: toSession(terminated)}, nil
		},
	})
}
