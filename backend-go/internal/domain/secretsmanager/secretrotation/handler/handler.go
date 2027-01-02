// Package handler exposes secret rotations over HTTP.
// Spec: backend/src/ee/routes/v2/secret-rotation-v2-routers.
package handler

import (
	"context"
	_ "embed"
	"encoding/json"
	"net/http"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretrotation/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretrotation/service"
	"github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// options is listSecretRotationOptions() as the TS backend renders it.
//
//go:embed options.json
var options json.RawMessage

type AuditRecorder interface {
	Record(ctx context.Context, actor *auth.Identity, in *auditlog.RecordInput)
}

type Handler struct {
	svc   *service.Service
	audit AuditRecorder
}

func New(svc *service.Service, audit AuditRecorder) *Handler { return &Handler{svc: svc, audit: audit} }

type (
	ConnectionRef struct {
		App  string    `json:"app"`
		Name string    `json:"name"`
		ID   uuid.UUID `json:"id"`
	}
	EnvironmentRef struct {
		Slug string    `json:"slug"`
		Name string    `json:"name"`
		ID   uuid.UUID `json:"id"`
	}
	FolderRef struct {
		ID   uuid.UUID `json:"id"`
		Path string    `json:"path"`
	}
	RotateAtUTC struct {
		Hours   int `json:"hours"`
		Minutes int `json:"minutes"`
	}
)

// Rotation is the wire shape (BaseSecretRotationSchema plus the provider's type, parameters and
// secretsMapping).
type Rotation struct {
	ID                      uuid.UUID       `json:"id"`
	Name                    string          `json:"name"`
	Description             *string         `json:"description"`
	IsAutoRotationEnabled   bool            `json:"isAutoRotationEnabled"`
	ActiveIndex             int             `json:"activeIndex"`
	FolderID                uuid.UUID       `json:"folderId"`
	ConnectionID            uuid.UUID       `json:"connectionId"`
	CreatedAt               time.Time       `json:"createdAt"`
	UpdatedAt               time.Time       `json:"updatedAt"`
	RotationInterval        int             `json:"rotationInterval"`
	RotationStatus          string          `json:"rotationStatus"`
	LastRotationAttemptedAt time.Time       `json:"lastRotationAttemptedAt"`
	LastRotatedAt           time.Time       `json:"lastRotatedAt"`
	LastRotationJobID       *string         `json:"lastRotationJobId"`
	NextRotationAt          *time.Time      `json:"nextRotationAt"`
	IsLastRotationManual    bool            `json:"isLastRotationManual"`
	Connection              ConnectionRef   `json:"connection"`
	Environment             EnvironmentRef  `json:"environment"`
	ProjectID               string          `json:"projectId"`
	Folder                  FolderRef       `json:"folder"`
	RotateAtUTC             RotateAtUTC     `json:"rotateAtUtc"`
	LastRotationMessage     *string         `json:"lastRotationMessage"`
	Type                    string          `json:"type"`
	Parameters              json.RawMessage `json:"parameters"`
	SecretsMapping          json.RawMessage `json:"secretsMapping"`
}

func toRotation(v *service.View) Rotation {
	r := v.Rotation.Record()
	params := r.Parameters
	if len(params) == 0 {
		params = json.RawMessage(`{}`)
	}
	return Rotation{
		ID: r.ID, Name: r.Name, Description: r.Description, IsAutoRotationEnabled: r.IsAutoRotationEnabled,
		ActiveIndex: r.ActiveIndex, FolderID: r.Location.FolderID, ConnectionID: r.Connection.ID,
		CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt, RotationInterval: r.RotationInterval,
		RotationStatus: string(r.Status), LastRotationAttemptedAt: r.LastRotationAttemptedAt,
		LastRotatedAt: r.LastRotatedAt, LastRotationJobID: r.LastRotationJobID, NextRotationAt: r.NextRotationAt,
		IsLastRotationManual: r.IsLastRotationManual,
		Connection:           ConnectionRef{App: r.Connection.App, Name: r.Connection.Name, ID: r.Connection.ID},
		Environment:          EnvironmentRef{Slug: r.Location.EnvSlug, Name: r.Location.EnvName, ID: r.Location.EnvID},
		ProjectID:            r.Location.ProjectID,
		Folder:               FolderRef{ID: r.Location.FolderID, Path: r.Location.FolderPath},
		RotateAtUTC:          RotateAtUTC{Hours: r.RotateAt.Hours, Minutes: r.RotateAt.Minutes},
		LastRotationMessage:  v.LastRotationMessage, Type: string(r.Type), Parameters: params,
		SecretsMapping: r.SecretsMapping.JSON(),
	}
}

func toRotations(views []*service.View) []Rotation {
	out := make([]Rotation, len(views))
	for i, v := range views {
		out[i] = toRotation(v)
	}
	return out
}

type (
	optionsRes struct {
		SecretRotationOptions json.RawMessage `json:"secretRotationOptions"`
	}
	listReq struct {
		ProjectID string `query:"projectId" validate:"required" doc:"The ID of the project to list Secret Rotations from."`
	}
	listRes struct {
		SecretRotations []Rotation `json:"secretRotations"`
	}
	byIDReq struct {
		RotationID uuid.UUID `path:"rotationId"`
	}
	byNameReq struct {
		RotationName string `path:"rotationName" validate:"required"`
		ProjectID    string `query:"projectId" validate:"required"`
		SecretPath   string `query:"secretPath" validate:"required"`
		Environment  string `query:"environment" validate:"required"`
	}
	rotationRes struct {
		SecretRotation Rotation `json:"secretRotation"`
	}
	deleteReq struct {
		RotationID                 uuid.UUID `path:"rotationId"`
		DeleteSecrets              string    `query:"deleteSecrets" validate:"omitempty,oneof=true false"`
		RevokeGeneratedCredentials string    `query:"revokeGeneratedCredentials" validate:"omitempty,oneof=true false"`
	}
	generatedCredentialsRes struct {
		GeneratedCredentials json.RawMessage `json:"generatedCredentials"`
		ActiveIndex          int             `json:"activeIndex"`
		RotationID           uuid.UUID       `json:"rotationId"`
		Type                 string          `json:"type"`
	}
)

var authModes = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)

var tags = []string{"Secret Rotations"}

// Register mounts the routes; the caller supplies the /api/v2/secret-rotations prefix.
func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[route.Empty, optionsRes]{
		Method: http.MethodGet, Path: "/options",
		OperationID: "listSecretRotationOptions", Tags: tags, RateLimit: route.ReadLimit, Auth: authModes,
		Handler: func(context.Context, *route.Empty) (*optionsRes, error) {
			return &optionsRes{SecretRotationOptions: options}, nil
		},
	})

	route.Register(r, route.Route[listReq, listRes]{
		Method: http.MethodGet, Path: "/",
		OperationID: "listSecretRotations", Tags: tags, RateLimit: route.ReadLimit, Auth: authModes,
		Handler: func(ctx context.Context, req *listReq) (*listRes, error) {
			return h.list(ctx, req.ProjectID, nil)
		},
	})

	for _, t := range models.AllTypes {
		h.registerType(r, t)
	}
}

func (h *Handler) list(ctx context.Context, projectID string, rotationType *models.Type) (*listRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	views, err := h.svc.List(ctx, actor, projectID, rotationType)
	if err != nil {
		return nil, err
	}
	ids := make([]string, len(views))
	for i, v := range views {
		ids[i] = v.Rotation.ID().String()
	}
	meta := auditlog.GetSecretRotationsEventMetadata{Count: len(views), RotationIDs: ids}
	if rotationType != nil {
		typ := string(*rotationType)
		meta.Type = &typ
	}
	h.audit.Record(ctx, actor, &auditlog.RecordInput{
		ProjectID: projectID,
		Event:     auditlog.Event{Type: auditlog.EventTypeGetSecretRotations, Metadata: meta},
	})
	return &listRes{SecretRotations: toRotations(views)}, nil
}

func (h *Handler) registerType(r *route.Router, t models.Type) {
	prefix := "/" + string(t)
	id := t.OperationID()

	route.Register(r, route.Route[listReq, listRes]{
		Method: http.MethodGet, Path: prefix,
		OperationID: "list" + id + "Rotations", Tags: tags, RateLimit: route.ReadLimit, Auth: authModes,
		Handler: func(ctx context.Context, req *listReq) (*listRes, error) {
			return h.list(ctx, req.ProjectID, &t)
		},
	})

	route.Register(r, route.Route[byIDReq, rotationRes]{
		Method: http.MethodGet, Path: prefix + "/{rotationId}",
		OperationID: "get" + id + "Rotation", Tags: tags, RateLimit: route.ReadLimit, Auth: authModes,
		Handler: func(ctx context.Context, req *byIDReq) (*rotationRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			v, err := h.svc.GetByID(ctx, actor, t, req.RotationID)
			if err != nil {
				return nil, err
			}
			loc := v.Rotation.Location()
			h.audit.Record(ctx, actor, &auditlog.RecordInput{
				ProjectID: loc.ProjectID,
				Event: auditlog.Event{Type: auditlog.EventTypeGetSecretRotation, Metadata: auditlog.GetSecretRotationEventMetadata{
					RotationID: req.RotationID.String(), Type: string(t), SecretPath: loc.FolderPath, Environment: loc.EnvSlug,
				}},
			})
			return &rotationRes{SecretRotation: toRotation(v)}, nil
		},
	})

	route.Register(r, route.Route[byNameReq, rotationRes]{
		Method: http.MethodGet, Path: prefix + "/rotation-name/{rotationName}",
		OperationID: "get" + id + "RotationByName", Tags: tags, RateLimit: route.ReadLimit, Auth: authModes,
		Handler: func(ctx context.Context, req *byNameReq) (*rotationRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			v, err := h.svc.GetByName(ctx, actor, service.GetByNameInput{
				Type: t, Name: req.RotationName, ProjectID: req.ProjectID, Environment: req.Environment, SecretPath: req.SecretPath,
			})
			if err != nil {
				return nil, err
			}
			h.audit.Record(ctx, actor, &auditlog.RecordInput{
				ProjectID: req.ProjectID,
				Event: auditlog.Event{Type: auditlog.EventTypeGetSecretRotation, Metadata: auditlog.GetSecretRotationEventMetadata{
					RotationID: v.Rotation.ID().String(), Type: string(t), SecretPath: req.SecretPath, Environment: req.Environment,
				}},
			})
			return &rotationRes{SecretRotation: toRotation(v)}, nil
		},
	})

	route.Register(r, route.Route[deleteReq, rotationRes]{
		Method: http.MethodDelete, Path: prefix + "/{rotationId}",
		OperationID: "delete" + id + "Rotation", Tags: tags, RateLimit: route.WriteLimit, Auth: authModes,
		Handler: func(ctx context.Context, req *deleteReq) (*rotationRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			in := service.DeleteInput{
				Type: t, ID: req.RotationID, DeleteSecrets: req.DeleteSecrets == "true",
				RevokeGeneratedCredentials: req.RevokeGeneratedCredentials == "true",
			}
			v, err := h.svc.Delete(ctx, actor, in)
			if err != nil {
				return nil, err
			}
			h.audit.Record(ctx, actor, &auditlog.RecordInput{
				ProjectID: v.Rotation.ProjectID(),
				Event: auditlog.Event{Type: auditlog.EventTypeDeleteSecretRotation, Metadata: auditlog.DeleteSecretRotationEventMetadata{
					Type: string(t), RotationID: req.RotationID.String(), DeleteSecrets: in.DeleteSecrets,
					RevokeGeneratedCredentials: in.RevokeGeneratedCredentials,
				}},
			})
			return &rotationRes{SecretRotation: toRotation(v)}, nil
		},
	})

	route.Register(r, route.Route[byIDReq, generatedCredentialsRes]{
		Method: http.MethodGet, Path: prefix + "/{rotationId}/generated-credentials",
		OperationID: "get" + id + "RotationGeneratedCredentials", Tags: tags, RateLimit: route.ReadLimit, Auth: authModes,
		Handler: func(ctx context.Context, req *byIDReq) (*generatedCredentialsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			rotation, creds, err := h.svc.GeneratedCredentials(ctx, actor, t, req.RotationID)
			if err != nil {
				return nil, err
			}
			loc := rotation.Location()
			h.audit.Record(ctx, actor, &auditlog.RecordInput{
				ProjectID: loc.ProjectID,
				Event: auditlog.Event{Type: auditlog.EventTypeGetSecretRotationGeneratedCredentials, Metadata: auditlog.GetSecretRotationCredentialsEventMetadata{
					Type: string(t), RotationID: req.RotationID.String(), SecretPath: loc.FolderPath, Environment: loc.EnvSlug,
				}},
			})
			return &generatedCredentialsRes{
				GeneratedCredentials: creds, ActiveIndex: rotation.ActiveIndex(), RotationID: req.RotationID, Type: string(t),
			}, nil
		},
	})

	h.registerWrites(r, t, prefix, id)
}
