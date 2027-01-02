package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type (
	syncIDReq struct {
		SyncID uuid.UUID `path:"syncId" doc:"The ID of the Secret Sync."`
	}
	byNameReq struct {
		SyncName  string `path:"syncName" doc:"The name of the Secret Sync."`
		ProjectID string `query:"projectId" doc:"The ID of the project the Secret Sync is in."`
	}
	syncRes struct {
		SecretSync SecretSync `json:"secretSync"`
	}

	createBody struct {
		Name                 string         `json:"name"`
		ProjectID            string         `json:"projectId"`
		Description          *string        `json:"description,omitempty"`
		ConnectionID         string         `json:"connectionId" validate:"required,uuid"`
		Environment          string         `json:"environment"`
		SecretPath           string         `json:"secretPath"`
		IncludeAllSubFolders *bool          `json:"includeAllSubFolders,omitempty"`
		IsAutoSyncEnabled    *bool          `json:"isAutoSyncEnabled,omitempty"`
		DestinationConfig    map[string]any `json:"destinationConfig" validate:"required"`
		SyncOptions          map[string]any `json:"syncOptions" validate:"required"`
	}
	createReq struct {
		Body createBody
	}

	updateBody struct {
		Name                 *string         `json:"name,omitempty"`
		ConnectionID         *string         `json:"connectionId,omitempty" validate:"omitempty,uuid"`
		Description          json.RawMessage `json:"description,omitempty"`
		Environment          *string         `json:"environment,omitempty"`
		SecretPath           *string         `json:"secretPath,omitempty"`
		IncludeAllSubFolders *bool           `json:"includeAllSubFolders,omitempty"`
		IsAutoSyncEnabled    *bool           `json:"isAutoSyncEnabled,omitempty"`
		DestinationConfig    map[string]any  `json:"destinationConfig,omitempty"`
		SyncOptions          map[string]any  `json:"syncOptions,omitempty"`
	}
	updateReq struct {
		SyncID uuid.UUID `path:"syncId" doc:"The ID of the Secret Sync to update."`
		Body   updateBody
	}

	deleteReq struct {
		SyncID        uuid.UUID `path:"syncId" doc:"The ID of the Secret Sync to delete."`
		RemoveSecrets string    `query:"removeSecrets" default:"false" validate:"oneof=true false" enum:"true,false"`
	}
	importReq struct {
		SyncID         uuid.UUID `path:"syncId" doc:"The ID of the Secret Sync to import secrets from."`
		ImportBehavior string    `query:"importBehavior" validate:"required,oneof=prioritize-source prioritize-destination" enum:"prioritize-source,prioritize-destination"`
	}

	checkDestinationReq struct {
		Body struct {
			DestinationConfig any            `json:"destinationConfig"`
			ConnectionID      *string        `json:"connectionId" validate:"omitempty,uuid"`
			SyncOptions       map[string]any `json:"syncOptions"`
			ExcludeSyncID     *string        `json:"excludeSyncId" validate:"omitempty,uuid"`
			ProjectID         string         `json:"projectId" validate:"required"`
		}
	}
	checkDestinationRes struct {
		HasDuplicate       bool    `json:"hasDuplicate"`
		DuplicateProjectID *string `json:"duplicateProjectId,omitempty"`
	}

	conflictsReq struct {
		Body struct {
			ProjectID   string `json:"projectId" validate:"required"`
			Environment string `json:"environment"`
			SecretPath  string `json:"secretPath"`
			KeySchema   string `json:"keySchema"`
		}
	}
	conflict struct {
		Key   string   `json:"key"`
		Paths []string `json:"paths"`
	}
	folderCount struct {
		Path        string `json:"path"`
		SecretCount int    `json:"secretCount"`
	}
	conflictsRes struct {
		Conflicts []conflict    `json:"conflicts"`
		Folders   []folderCount `json:"folders"`
	}
)

func (b *createBody) validate() error {
	b.Name = strings.TrimSpace(b.Name)
	if err := slugProblem(b.Name, "name", 256); err != nil {
		return err
	}
	if err := validateProjectID(&b.ProjectID); err != nil {
		return err
	}
	if err := validateDescription(b.Description); err != nil {
		return err
	}
	b.Environment = strings.TrimSpace(b.Environment)
	if err := slugProblem(b.Environment, "environment", 64); err != nil {
		return err
	}
	path, err := secretPath(b.SecretPath, "Secret path required")
	b.SecretPath = path
	return err
}

func validateDescription(description *string) error {
	if description == nil {
		return nil
	}
	*description = strings.TrimSpace(*description)
	if len(*description) > 256 {
		return errutil.Invalid("Description cannot exceed 256 characters", "description")
	}
	return nil
}

func (b *updateBody) validate() error {
	if b.Name != nil {
		*b.Name = strings.TrimSpace(*b.Name)
		if err := slugProblem(*b.Name, "name", 256); err != nil {
			return err
		}
	}
	if b.Environment != nil {
		*b.Environment = strings.TrimSpace(*b.Environment)
		if err := slugProblem(*b.Environment, "environment", 64); err != nil {
			return err
		}
	}
	if b.SecretPath != nil {
		path, err := secretPath(*b.SecretPath, "Invalid secret path")
		if err != nil {
			return err
		}
		b.SecretPath = &path
	}
	description, err := b.description()
	if err != nil || description == nil || *description == nil {
		return err
	}
	return validateDescription(*description)
}

// description tells an absent description (nil) from an explicit null (pointer to nil).
func (b *updateBody) description() (**string, error) {
	if len(b.Description) == 0 {
		return nil, nil
	}
	var value *string
	if err := json.Unmarshal(b.Description, &value); err != nil {
		return nil, errutil.Invalid("Expected string, received "+jsonKind(b.Description), "description")
	}
	return &value, nil
}

func jsonKind(raw json.RawMessage) string {
	switch strings.TrimSpace(string(raw))[0] {
	case '{':
		return "object"
	case '[':
		return "array"
	case 't', 'f':
		return "boolean"
	default:
		return "number"
	}
}

func parseOptionalUUID(value *string) *uuid.UUID {
	if value == nil {
		return nil
	}
	id, err := uuid.Parse(*value)
	if err != nil {
		return nil
	}
	return &id
}

func (h *Handler) registerDestination(r *route.Router, d models.Destination) {
	name, op := d.Name(), d.Info().OperationName

	route.Register(r, route.Route[listReq, listRes]{
		Method: http.MethodGet, Path: "/",
		OperationID: "list" + op + "SecretSyncs", Tags: tags, RateLimit: route.ReadLimit, Auth: authModes,
		Description: "List the " + name + " Syncs for the specified project.",
		Validate:    func(_ context.Context, req *listReq) error { return validateProjectID(&req.ProjectID) },
		Handler: func(ctx context.Context, req *listReq) (*listRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			found, err := h.svc.List(ctx, actor, req.ProjectID, d)
			if err != nil {
				return nil, err
			}
			ids := make([]uuid.UUID, len(found))
			for i, s := range found {
				ids[i] = s.ID()
			}
			if err := h.record(ctx, actor, req.ProjectID, auditlog.EventTypeGetSecretSyncs, map[string]any{
				"destination": d, "count": len(found), "syncIds": ids,
			}); err != nil {
				return nil, err
			}
			return &listRes{SecretSyncs: toSecretSyncs(found)}, nil
		},
	})

	route.Register(r, route.Route[syncIDReq, syncRes]{
		Method: http.MethodGet, Path: "/{syncId}",
		OperationID: "get" + op + "SecretSync", Tags: tags, RateLimit: route.ReadLimit, Auth: authModes,
		Description: "Get the specified " + name + " Sync by ID.",
		Handler: func(ctx context.Context, req *syncIDReq) (*syncRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			sync, err := h.svc.Get(ctx, actor, d, req.SyncID)
			if err != nil {
				return nil, err
			}
			if err := h.record(ctx, actor, sync.ProjectID(), auditlog.EventTypeGetSecretSync, map[string]any{
				"syncId": req.SyncID, "destination": d,
			}); err != nil {
				return nil, err
			}
			return &syncRes{SecretSync: toSecretSync(sync)}, nil
		},
	})

	route.Register(r, route.Route[byNameReq, syncRes]{
		Method: http.MethodGet, Path: "/sync-name/{syncName}",
		OperationID: "get" + op + "SecretSyncByName", Tags: tags, RateLimit: route.ReadLimit, Auth: authModes,
		Description: "Get the specified " + name + " Sync by name and project ID.",
		Validate:    func(_ context.Context, req *byNameReq) error { return validateProjectID(&req.ProjectID) },
		Handler: func(ctx context.Context, req *byNameReq) (*syncRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			sync, err := h.svc.GetByName(ctx, actor, d, req.ProjectID, req.SyncName)
			if err != nil {
				return nil, err
			}
			if err := h.record(ctx, actor, req.ProjectID, auditlog.EventTypeGetSecretSync, map[string]any{
				"syncId": sync.ID(), "destination": d,
			}); err != nil {
				return nil, err
			}
			return &syncRes{SecretSync: toSecretSync(sync)}, nil
		},
	})

	route.Register(r, route.Route[createReq, syncRes]{
		Method: http.MethodPost, Path: "/",
		OperationID: "create" + op + "SecretSync", Tags: tags, RateLimit: route.WriteLimit, Auth: authModes,
		Description: "Create a " + name + " Sync for the specified project environment.",
		Validate:    func(_ context.Context, req *createReq) error { return req.Body.validate() },
		Handler: func(ctx context.Context, req *createReq) (*syncRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			b := req.Body
			autoSync := b.IsAutoSyncEnabled == nil || *b.IsAutoSyncEnabled
			sync, err := h.svc.Create(ctx, actor, service.CreateInput{
				Destination: d, Name: b.Name, Description: b.Description, ProjectID: b.ProjectID,
				ConnectionID: uuid.MustParse(b.ConnectionID), Environment: b.Environment, SecretPath: b.SecretPath,
				IsAutoSyncEnabled: autoSync, SyncOptions: b.SyncOptions, DestinationConfig: b.DestinationConfig,
				IncludeAllSubFolders: b.IncludeAllSubFolders,
			})
			if err != nil {
				return nil, err
			}
			b.IsAutoSyncEnabled = &autoSync
			if err := h.record(ctx, actor, sync.ProjectID(), auditlog.EventTypeCreateSecretSync,
				bodyMetadata(b, map[string]any{"syncId": sync.ID(), "destination": d})); err != nil {
				return nil, err
			}
			return &syncRes{SecretSync: toSecretSync(sync)}, nil
		},
	})

	route.Register(r, route.Route[updateReq, syncRes]{
		Method: http.MethodPatch, Path: "/{syncId}",
		OperationID: "update" + op + "SecretSync", Tags: tags, RateLimit: route.WriteLimit, Auth: authModes,
		Description: "Update the specified " + name + " Sync.",
		Validate:    func(_ context.Context, req *updateReq) error { return req.Body.validate() },
		Handler: func(ctx context.Context, req *updateReq) (*syncRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			b := req.Body
			description, err := b.description()
			if err != nil {
				return nil, err
			}
			sync, err := h.svc.Update(ctx, actor, service.UpdateInput{
				Destination: d, ID: req.SyncID, Name: b.Name, Description: description,
				ConnectionID: parseOptionalUUID(b.ConnectionID), Environment: b.Environment, SecretPath: b.SecretPath,
				IsAutoSyncEnabled: b.IsAutoSyncEnabled, SyncOptions: b.SyncOptions, DestinationConfig: b.DestinationConfig,
				IncludeAllSubFolders: b.IncludeAllSubFolders,
			})
			if err != nil {
				return nil, err
			}
			if err := h.record(ctx, actor, sync.ProjectID(), auditlog.EventTypeUpdateSecretSync,
				bodyMetadata(b, map[string]any{"syncId": req.SyncID, "destination": d})); err != nil {
				return nil, err
			}
			return &syncRes{SecretSync: toSecretSync(sync)}, nil
		},
	})

	route.Register(r, route.Route[deleteReq, syncRes]{
		Method: http.MethodDelete, Path: "/{syncId}",
		OperationID: "delete" + op + "SecretSync", Tags: tags, RateLimit: route.WriteLimit, Auth: authModes,
		Description: "Delete the specified " + name + " Sync.",
		Handler: func(ctx context.Context, req *deleteReq) (*syncRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			removeSecrets := req.RemoveSecrets == "true"
			sync, err := h.svc.Delete(ctx, actor, d, req.SyncID, removeSecrets)
			if err != nil {
				return nil, err
			}
			if err := h.record(ctx, actor, "", auditlog.EventTypeDeleteSecretSync, map[string]any{
				"destination": d, "syncId": req.SyncID, "removeSecrets": removeSecrets,
			}); err != nil {
				return nil, err
			}
			return &syncRes{SecretSync: toSecretSync(sync)}, nil
		},
	})

	route.Register(r, route.Route[syncIDReq, syncRes]{
		Method: http.MethodPost, Path: "/{syncId}/sync-secrets",
		OperationID: "sync" + op + "SecretSync", Tags: tags, RateLimit: route.WriteLimit, Auth: authModes,
		Description: "Trigger a sync for the specified " + name + " Sync.",
		Handler: func(ctx context.Context, req *syncIDReq) (*syncRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			sync, err := h.svc.TriggerSync(ctx, actor, d, req.SyncID)
			if err != nil {
				return nil, err
			}
			return &syncRes{SecretSync: toSecretSync(sync)}, nil
		},
	})

	route.Register(r, route.Route[importReq, syncRes]{
		Method: http.MethodPost, Path: "/{syncId}/import-secrets",
		OperationID: "import" + op + "SecretSyncSecrets", Tags: tags, RateLimit: route.WriteLimit, Auth: authModes,
		Description: "Import secrets from the specified " + name + " Sync destination.",
		Handler: func(ctx context.Context, req *importReq) (*syncRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			sync, err := h.svc.TriggerImport(ctx, actor, d, req.SyncID, models.ImportBehavior(req.ImportBehavior))
			if err != nil {
				return nil, err
			}
			return &syncRes{SecretSync: toSecretSync(sync)}, nil
		},
	})

	route.Register(r, route.Route[syncIDReq, syncRes]{
		Method: http.MethodPost, Path: "/{syncId}/remove-secrets",
		OperationID: "remove" + op + "SecretSyncSecrets", Tags: tags, RateLimit: route.WriteLimit, Auth: authModes,
		Description: "Remove previously synced secrets from the specified " + name + " Sync destination.",
		Handler: func(ctx context.Context, req *syncIDReq) (*syncRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			sync, err := h.svc.TriggerRemove(ctx, actor, d, req.SyncID)
			if err != nil {
				return nil, err
			}
			return &syncRes{SecretSync: toSecretSync(sync)}, nil
		},
	})

	route.Register(r, route.Route[checkDestinationReq, checkDestinationRes]{
		Method: http.MethodPost, Path: "/check-destination",
		OperationID: "check" + op + "SecretSyncDestination", Tags: tags, RateLimit: route.ReadLimit, Auth: authModes,
		Hidden: true,
		Handler: func(ctx context.Context, req *checkDestinationReq) (*checkDestinationRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			config, _ := req.Body.DestinationConfig.(map[string]any)
			dup, err := h.svc.CheckDuplicateDestination(ctx, actor, service.DuplicateInput{
				Destination: d, ProjectID: req.Body.ProjectID, DestinationConfig: config,
				ConnectionID: parseOptionalUUID(req.Body.ConnectionID), ExcludeSyncID: parseOptionalUUID(req.Body.ExcludeSyncID),
			})
			if err != nil {
				return nil, err
			}
			return &checkDestinationRes{HasDuplicate: dup.HasDuplicate, DuplicateProjectID: dup.ProjectID}, nil
		},
	})

	route.Register(r, route.Route[conflictsReq, conflictsRes]{
		Method: http.MethodPost, Path: "/recursive-conflicts",
		OperationID: "check" + op + "SecretSyncRecursiveConflicts", Tags: tags, RateLimit: route.ReadLimit, Auth: authModes,
		Hidden: true,
		Validate: func(_ context.Context, req *conflictsReq) error {
			req.Body.Environment = strings.TrimSpace(req.Body.Environment)
			if err := slugProblem(req.Body.Environment, "environment", 64); err != nil {
				return err
			}
			path, err := secretPath(req.Body.SecretPath, "Secret path required")
			req.Body.SecretPath = path
			if err != nil {
				return err
			}
			if problem := models.KeySchemaProblem(req.Body.KeySchema); problem != "" {
				return errutil.Invalid(problem, "keySchema")
			}
			req.Body.KeySchema = strings.TrimSpace(req.Body.KeySchema)
			return nil
		},
		Handler: func(ctx context.Context, req *conflictsReq) (*conflictsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			found, folders, err := h.svc.RecursiveConflicts(ctx, actor, req.Body.ProjectID, req.Body.Environment, req.Body.SecretPath, req.Body.KeySchema)
			if err != nil {
				return nil, err
			}
			res := &conflictsRes{Conflicts: make([]conflict, len(found)), Folders: make([]folderCount, len(folders))}
			for i, c := range found {
				res.Conflicts[i] = conflict{Key: c.Key, Paths: c.Paths}
			}
			for i, f := range folders {
				res.Folders[i] = folderCount{Path: f.Path, SecretCount: f.SecretCount}
			}
			return res, nil
		},
	})
}
