// Package handler serves /api/v2/service-token.
// Spec: backend/src/server/routes/v2/service-token-router.ts.
package handler

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/platform/servicetoken/models"
	"github.com/infisical/api/internal/domain/platform/servicetoken/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"

	auditlog "github.com/infisical/api/internal/platform/audit"
)

type AuditRecorder interface {
	Record(ctx context.Context, actor *auth.Identity, in *auditlog.RecordInput)
}

type Handler struct {
	tokens *service.Service
	audit  AuditRecorder
}

func New(tokens *service.Service, audit AuditRecorder) *Handler {
	return &Handler{tokens: tokens, audit: audit}
}

type scope struct {
	Environment string `json:"environment"`
	SecretPath  string `json:"secretPath"`
}

// sanitizedToken is the token without its secret hash and encrypted project key.
type sanitizedToken struct {
	ID                     string     `json:"id"`
	Name                   string     `json:"name"`
	Scopes                 []scope    `json:"scopes"`
	Permissions            []string   `json:"permissions"`
	LastUsed               *time.Time `json:"lastUsed"`
	ExpiresAt              *time.Time `json:"expiresAt"`
	CreatedAt              time.Time  `json:"createdAt"`
	UpdatedAt              time.Time  `json:"updatedAt"`
	CreatedBy              string     `json:"createdBy"`
	ProjectID              string     `json:"projectId"`
	ExpiryNotificationSent *bool      `json:"expiryNotificationSent"`
}

func toScopes(in []models.Scope) []scope {
	out := make([]scope, 0, len(in))
	for _, s := range in {
		out = append(out, scope{Environment: s.Environment, SecretPath: s.SecretPath})
	}
	return out
}

func toSanitizedToken(token *models.Token) sanitizedToken {
	r := token.Record()
	permissions := make([]string, 0, len(r.Permissions))
	for _, permission := range r.Permissions {
		permissions = append(permissions, string(permission))
	}
	return sanitizedToken{
		ID: r.ID, Name: r.Name, Scopes: toScopes(r.Scopes), Permissions: permissions, LastUsed: r.LastUsed, ExpiresAt: r.ExpiresAt,
		CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt, CreatedBy: r.CreatedBy, ProjectID: r.ProjectID,
		ExpiryNotificationSent: r.ExpiryNotificationSent,
	}
}

type (
	// ownTokenRes keeps the Mongo-era fields (_id, __v, workspace, user) the deprecated Python SDK parses.
	ownTokenRes struct {
		sanitizedToken
		SecretHash   string      `json:"secretHash"`
		EncryptedKey *string     `json:"encryptedKey"`
		IV           *string     `json:"iv"`
		Tag          *string     `json:"tag"`
		Workspace    string      `json:"workspace"`
		User         creatorUser `json:"user"`
		MongoID      string      `json:"_id"`
		MongoVersion int         `json:"__v"`
	}
	creatorUser struct {
		AuthMethods  []string  `json:"authMethods"`
		ID           string    `json:"id"`
		CreatedAt    time.Time `json:"createdAt"`
		UpdatedAt    time.Time `json:"updatedAt"`
		Devices      any       `json:"devices"`
		Email        *string   `json:"email"`
		FirstName    *string   `json:"firstName"`
		LastName     *string   `json:"lastName"`
		MongoVersion int       `json:"__v"`
		MongoID      string    `json:"_id"`
		// MFAMethods is deprecated and always null.
		MFAMethods []string `json:"mfaMethods"`
	}

	createReq struct {
		Body struct {
			Name         *string `json:"name" validate:"required"`
			WorkspaceID  *string `json:"workspaceId" validate:"required"`
			Scopes       []scope `json:"scopes" validate:"required,min=1"`
			EncryptedKey *string `json:"encryptedKey" validate:"required"`
			IV           *string `json:"iv" validate:"required"`
			Tag          *string `json:"tag" validate:"required"`
			// ExpiresIn is in seconds; null or zero means the token never expires.
			ExpiresIn   *float64 `json:"expiresIn"`
			Permissions []string `json:"permissions" validate:"required,dive,oneof=read write" enum:"read,write"`
		}
	}
	createRes struct {
		ServiceToken     string         `json:"serviceToken"`
		ServiceTokenData sanitizedToken `json:"serviceTokenData"`
	}
	deleteReq struct {
		ServiceTokenID string `path:"serviceTokenId"`
	}
	deleteRes struct {
		ServiceTokenData sanitizedToken `json:"serviceTokenData"`
	}
)

// removeTrailingSlash leaves the root path alone.
func removeTrailingSlash(path string) string {
	if path == "/" {
		return path
	}
	return strings.TrimSuffix(path, "/")
}

func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[route.Empty, ownTokenRes]{
		Method:      http.MethodGet,
		Path:        "/",
		OperationID: "getServiceToken",
		Tags:        []string{"Service Tokens"},
		Description: "Return Infisical Token data",
		RateLimit:   route.ReadLimit,
		Auth:        route.Auth(auth.AuthModeServiceToken),
		Handler: func(ctx context.Context, _ *route.Empty) (*ownTokenRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			own, err := h.tokens.GetOwn(ctx, actor)
			if err != nil {
				return nil, err
			}
			r, creator := own.Token.Record(), own.Creator
			return &ownTokenRes{
				sanitizedToken: toSanitizedToken(own.Token),
				SecretHash:     r.SecretHash, EncryptedKey: r.EncryptedKey, IV: r.IV, Tag: r.Tag,
				Workspace: r.ProjectID, MongoID: r.ID,
				User: creatorUser{
					AuthMethods: creator.AuthMethods, ID: creator.ID, CreatedAt: creator.CreatedAt, UpdatedAt: creator.UpdatedAt,
					Devices: creator.Devices, Email: creator.Email, FirstName: creator.FirstName, LastName: creator.LastName,
					MongoID: creator.ID,
				},
			}, nil
		},
	})

	route.Register(r, route.Route[createReq, createRes]{
		Method:      http.MethodPost,
		Path:        "/",
		OperationID: "createServiceToken",
		Hidden:      true,
		RateLimit:   route.WriteLimit,
		Auth:        route.Auth(auth.AuthModeJWT),
		Handler: func(ctx context.Context, req *createReq) (*createRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			body := req.Body
			in := service.CreateInput{
				Name: strings.TrimSpace(*body.Name), ProjectID: strings.TrimSpace(*body.WorkspaceID),
				EncryptedKey: strings.TrimSpace(*body.EncryptedKey), IV: strings.TrimSpace(*body.IV), Tag: strings.TrimSpace(*body.Tag),
			}
			if body.ExpiresIn != nil {
				in.ExpiresInSeconds = *body.ExpiresIn
			}
			auditScopes := make([]auditlog.CreateServiceTokenEventMetadataScopesItem, 0, len(body.Scopes))
			for _, s := range body.Scopes {
				parsed := models.Scope{Environment: strings.TrimSpace(s.Environment), SecretPath: removeTrailingSlash(strings.TrimSpace(s.SecretPath))}
				in.Scopes = append(in.Scopes, parsed)
				auditScopes = append(auditScopes, auditlog.CreateServiceTokenEventMetadataScopesItem(parsed))
			}
			for _, permission := range body.Permissions {
				in.Permissions = append(in.Permissions, models.Permission(permission))
			}
			created, err := h.tokens.Create(ctx, actor, in)
			if err != nil {
				return nil, err
			}
			h.audit.Record(ctx, actor, &auditlog.RecordInput{
				ProjectID: created.Token.ProjectID(),
				Event: auditlog.Event{
					Type:     auditlog.EventTypeCreateServiceToken,
					Metadata: auditlog.CreateServiceTokenEventMetadata{Name: created.Token.Name(), Scopes: auditScopes},
				},
			})
			return &createRes{ServiceToken: created.Bearer, ServiceTokenData: toSanitizedToken(created.Token)}, nil
		},
	})

	route.Register(r, route.Route[deleteReq, deleteRes]{
		Method:      http.MethodDelete,
		Path:        "/{serviceTokenId}",
		OperationID: "deleteServiceToken",
		Hidden:      true,
		RateLimit:   route.WriteLimit,
		Auth:        route.Auth(auth.AuthModeJWT),
		Handler: func(ctx context.Context, req *deleteReq) (*deleteRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			id := strings.TrimSpace(req.ServiceTokenID)
			if id == "" {
				return nil, errutil.Invalid("Required", "serviceTokenId")
			}
			deleted, err := h.tokens.Delete(ctx, actor, id)
			if err != nil {
				return nil, err
			}
			scopes := make([]auditlog.DeleteServiceTokenEventMetadataScopesItem, 0, len(deleted.Scopes()))
			for _, s := range deleted.Scopes() {
				scopes = append(scopes, auditlog.DeleteServiceTokenEventMetadataScopesItem(s))
			}
			h.audit.Record(ctx, actor, &auditlog.RecordInput{
				ProjectID: deleted.ProjectID(),
				Event: auditlog.Event{
					Type:     auditlog.EventTypeDeleteServiceToken,
					Metadata: auditlog.DeleteServiceTokenEventMetadata{Name: deleted.Name(), Scopes: scopes},
				},
			})
			return &deleteRes{ServiceTokenData: toSanitizedToken(deleted)}, nil
		},
	})
}
