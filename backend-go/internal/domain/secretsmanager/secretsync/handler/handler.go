// Package handler exposes secret syncs over HTTP.
// Spec: backend/src/server/routes/v1/secret-sync-routers.
package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type AuditLog interface {
	RecordOrFail(ctx context.Context, actor *auth.Identity, in *auditlog.RecordInput) error
}

type Handler struct {
	svc   *service.Service
	audit AuditLog
}

func New(svc *service.Service, audit AuditLog) *Handler { return &Handler{svc: svc, audit: audit} }

var (
	tags        = []string{"Secret Syncs"}
	authModes   = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	slugPattern = regexp.MustCompile(`^[a-z0-9]+(?:-[a-z0-9]+)*$`)
)

// SecretSync is the wire shape (BaseSecretSyncSchema).
type SecretSync struct {
	ID                   uuid.UUID      `json:"id"`
	Name                 string         `json:"name"`
	Description          *string        `json:"description"`
	Destination          string         `json:"destination"`
	IsAutoSyncEnabled    bool           `json:"isAutoSyncEnabled"`
	Version              int            `json:"version"`
	DestinationConfig    map[string]any `json:"destinationConfig"`
	SyncOptions          map[string]any `json:"syncOptions"`
	ProjectID            string         `json:"projectId"`
	FolderID             *uuid.UUID     `json:"folderId"`
	ConnectionID         uuid.UUID      `json:"connectionId"`
	CreatedAt            time.Time      `json:"createdAt"`
	UpdatedAt            time.Time      `json:"updatedAt"`
	SyncStatus           *string        `json:"syncStatus"`
	LastSyncJobID        *string        `json:"lastSyncJobId"`
	LastSyncMessage      *string        `json:"lastSyncMessage"`
	LastSyncedAt         *time.Time     `json:"lastSyncedAt"`
	ImportStatus         *string        `json:"importStatus"`
	LastImportJobID      *string        `json:"lastImportJobId"`
	LastImportMessage    *string        `json:"lastImportMessage"`
	LastImportedAt       *time.Time     `json:"lastImportedAt"`
	RemoveStatus         *string        `json:"removeStatus"`
	LastRemoveJobID      *string        `json:"lastRemoveJobId"`
	LastRemoveMessage    *string        `json:"lastRemoveMessage"`
	LastRemovedAt        *time.Time     `json:"lastRemovedAt"`
	LastSyncResult       *string        `json:"lastSyncResult"`
	IncludeAllSubFolders bool           `json:"includeAllSubFolders"`
	Connection           Connection     `json:"connection"`
	Environment          *Environment   `json:"environment"`
	Folder               *Folder        `json:"folder"`
}

type Connection struct {
	App  string    `json:"app"`
	Name string    `json:"name"`
	ID   uuid.UUID `json:"id"`
}

type Environment struct {
	Slug string    `json:"slug"`
	Name string    `json:"name"`
	ID   uuid.UUID `json:"id"`
}

type Folder struct {
	ID   uuid.UUID `json:"id"`
	Path string    `json:"path"`
}

func statusString(s *models.Status) *string {
	if s == nil {
		return nil
	}
	v := string(*s)
	return &v
}

func emptyIfNil(m map[string]any) map[string]any {
	if m == nil {
		return map[string]any{}
	}
	return m
}

func toSecretSync(s *models.SecretSync) SecretSync {
	r := s.Record()
	out := SecretSync{
		ID: r.ID, Name: r.Name, Description: r.Description, Destination: string(r.Destination),
		IsAutoSyncEnabled: r.IsAutoSyncEnabled, Version: r.Version,
		DestinationConfig: emptyIfNil(r.DestinationConfig), SyncOptions: emptyIfNil(r.SyncOptions),
		ProjectID: r.ProjectID, FolderID: r.FolderID, ConnectionID: r.ConnectionID,
		CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
		SyncStatus: statusString(r.Sync.Status), LastSyncJobID: r.Sync.JobID, LastSyncMessage: r.Sync.Message, LastSyncedAt: r.Sync.At,
		ImportStatus: statusString(r.Import.Status), LastImportJobID: r.Import.JobID, LastImportMessage: r.Import.Message, LastImportedAt: r.Import.At,
		RemoveStatus: statusString(r.Remove.Status), LastRemoveJobID: r.Remove.JobID, LastRemoveMessage: r.Remove.Message, LastRemovedAt: r.Remove.At,
		LastSyncResult: r.LastSyncResult, IncludeAllSubFolders: r.IncludeAllSubFolders,
		Connection: Connection{App: r.Connection.App, Name: r.Connection.Name, ID: r.Connection.ID},
	}
	if r.Environment != nil {
		out.Environment = &Environment{Slug: r.Environment.Slug, Name: r.Environment.Name, ID: r.Environment.ID}
	}
	if r.Folder != nil {
		out.Folder = &Folder{ID: r.Folder.ID, Path: r.Folder.Path}
	}
	return out
}

func toSecretSyncs(found []*models.SecretSync) []SecretSync {
	out := make([]SecretSync, len(found))
	for i, s := range found {
		out[i] = toSecretSync(s)
	}
	return out
}

// Option is one entry of GET /options (TSecretSyncListItem); the optional keys appear only for
// destinations whose TS constant sets them.
type Option struct {
	Name                            string `json:"name"`
	Destination                     string `json:"destination"`
	Connection                      string `json:"connection"`
	CanImportSecrets                bool   `json:"canImportSecrets"`
	CanRemoveSecretsOnDeletion      bool   `json:"canRemoveSecretsOnDeletion"`
	Enterprise                      *bool  `json:"enterprise,omitempty"`
	SupportsKeySchema               *bool  `json:"supportsKeySchema,omitempty"`
	SupportsDisableSecretDeletion   *bool  `json:"supportsDisableSecretDeletion,omitempty"`
	SupportsPreserveFolderStructure *bool  `json:"supportsPreserveFolderStructure,omitempty"`
}

func toOption(d models.Destination) Option {
	info := d.Info()
	yes, no := true, false
	o := Option{
		Name: info.Name, Destination: string(d), Connection: info.Connection,
		CanImportSecrets: info.CanImportSecrets, CanRemoveSecretsOnDeletion: info.CanRemoveSecretsOnDeletion,
	}
	if info.Enterprise {
		o.Enterprise = &yes
	}
	if !info.SupportsKeySchema {
		o.SupportsKeySchema = &no
	}
	if !info.SupportsDisableSecretDeletion {
		o.SupportsDisableSecretDeletion = &no
	}
	if info.SupportsPreserveFolderStructure {
		o.SupportsPreserveFolderStructure = &yes
	}
	return o
}

// slugProblem is slugSchema({ field, max }) of the TS backend.
func slugProblem(value, field string, max int) error {
	switch {
	case len(value) < 1:
		return errutil.Invalid(field+" field must be at least 1 lowercase character", field)
	case len(value) > max:
		return errutil.Invalid(field+" field must be at most "+strconv.Itoa(max)+" lowercase characters", field)
	case !slugPattern.MatchString(value):
		return errutil.Invalid(field+" field can only contain lowercase letters, numbers, and hyphens", field)
	}
	return nil
}

// secretPath is the TS secretPath schema: trimmed, required, without a trailing slash.
func secretPath(value, emptyMessage string) (string, error) {
	value = strings.TrimSpace(value)
	if value == "" {
		return "", errutil.Invalid(emptyMessage, "secretPath")
	}
	if len(value) > 1 && strings.HasSuffix(value, "/") {
		value = strings.TrimSuffix(value, "/")
	}
	return value, nil
}

// bodyMetadata spreads a request body into audit metadata, as `...req.body` does in TS.
func bodyMetadata(body any, extra map[string]any) map[string]any {
	out := map[string]any{}
	if raw, err := json.Marshal(body); err == nil {
		_ = json.Unmarshal(raw, &out)
	}
	for k, v := range extra {
		out[k] = v
	}
	return out
}

func (h *Handler) record(ctx context.Context, actor *auth.Identity, projectID string, eventType auditlog.EventType, metadata any) error {
	return h.audit.RecordOrFail(ctx, actor, &auditlog.RecordInput{
		ProjectID: projectID,
		Event:     auditlog.Event{Type: eventType, Metadata: metadata},
	})
}

type (
	listReq struct {
		ProjectID string `query:"projectId" doc:"The ID of the project to list Secret Syncs from."`
	}
	listRes struct {
		SecretSyncs []SecretSync `json:"secretSyncs"`
	}
	optionsRes struct {
		SecretSyncOptions []Option `json:"secretSyncOptions"`
	}
)

func validateProjectID(projectID *string) error {
	*projectID = strings.TrimSpace(*projectID)
	if *projectID == "" {
		return errutil.Invalid("Project ID required", "projectId")
	}
	return nil
}

// Register mounts the routes; the caller supplies the /api/v1/secret-syncs prefix.
func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[route.Empty, optionsRes]{
		Method: http.MethodGet, Path: "/options",
		OperationID: "listSecretSyncOptions", Tags: tags, RateLimit: route.ReadLimit, Auth: authModes,
		Description: "List the available Secret Sync Options.",
		Handler: func(ctx context.Context, _ *route.Empty) (*optionsRes, error) {
			options := models.ListOptions()
			res := &optionsRes{SecretSyncOptions: make([]Option, len(options))}
			for i, d := range options {
				res.SecretSyncOptions[i] = toOption(d)
			}
			return res, nil
		},
	})
	route.Register(r, route.Route[listReq, listRes]{
		Method: http.MethodGet, Path: "/",
		OperationID: "listSecretSyncs", Tags: tags, RateLimit: route.ReadLimit, Auth: authModes,
		Description: "List all the Secret Syncs for the specified project.",
		Validate:    func(_ context.Context, req *listReq) error { return validateProjectID(&req.ProjectID) },
		Handler: func(ctx context.Context, req *listReq) (*listRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			found, err := h.svc.List(ctx, actor, req.ProjectID, "")
			if err != nil {
				return nil, err
			}
			ids := make([]uuid.UUID, len(found))
			for i, s := range found {
				ids[i] = s.ID()
			}
			if err := h.record(ctx, actor, req.ProjectID, auditlog.EventTypeGetSecretSyncs, map[string]any{
				"syncIds": ids, "count": len(found),
			}); err != nil {
				return nil, err
			}
			return &listRes{SecretSyncs: toSecretSyncs(found)}, nil
		},
	})
	for _, d := range models.Destinations() {
		r.Route("/"+string(d), func(r *route.Router) { h.registerDestination(r, d) })
	}
}
