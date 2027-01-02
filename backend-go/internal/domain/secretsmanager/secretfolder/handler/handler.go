// Package handler exposes secret folders over HTTP.
// Spec: backend/src/server/routes/v2/secret-folder-router.ts and v1/deprecated-secret-folder-router.ts.
package handler

import (
	"context"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretfolder/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretfolder/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// Audit records a project audit log event.
type Audit interface {
	Record(ctx context.Context, actor *auth.Identity, projectID string, event audit.EventType, metadata map[string]any)
}

type Handler struct {
	svc   *service.Service
	audit Audit
}

func New(svc *service.Service, recorder Audit) *Handler { return &Handler{svc: svc, audit: recorder} }

// Folder is the wire shape (SecretFoldersSchema).
type Folder struct {
	ID                 uuid.UUID  `json:"id"`
	Name               string     `json:"name"`
	Version            *int       `json:"version"`
	CreatedAt          time.Time  `json:"createdAt"`
	UpdatedAt          time.Time  `json:"updatedAt"`
	EnvID              uuid.UUID  `json:"envId"`
	ParentID           *uuid.UUID `json:"parentId"`
	IsReserved         *bool      `json:"isReserved"`
	Description        *string    `json:"description"`
	LastSecretModified *time.Time `json:"lastSecretModified"`
}

func toFolder(f *models.Folder) Folder {
	r := f.Record()
	return Folder{
		ID: r.ID, Name: r.Name, Version: r.Version, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt, EnvID: r.EnvID,
		ParentID: r.ParentID, IsReserved: r.IsReserved, Description: r.Description, LastSecretModified: r.LastSecretModified,
	}
}

type FolderWithPath struct {
	Folder
	Path string `json:"path"`
}

type ListedFolder struct {
	Folder
	RelativePath *string `json:"relativePath,omitempty"`
}

type FolderEnvironment struct {
	EnvID   uuid.UUID `json:"envId"`
	EnvName string    `json:"envName"`
	EnvSlug string    `json:"envSlug"`
}

type FolderDetail struct {
	Folder
	Environment FolderEnvironment `json:"environment"`
	Path        string            `json:"path"`
	ProjectID   string            `json:"projectId"`
}

// folderBody is the part of the create and update bodies shared by both API versions.
type folderBody struct {
	Environment string  `json:"environment" validate:"required" doc:"The slug of the environment."`
	Name        string  `json:"name" validate:"required" doc:"The name of the folder."`
	Path        string  `json:"path" doc:"The path of the parent folder." default:"/"`
	Description *string `json:"description" doc:"The description of the folder."`
}

func (b *folderBody) validate() error {
	b.Environment = strings.TrimSpace(b.Environment)
	b.Name = strings.TrimSpace(b.Name)
	if len(b.Name) > 255 {
		return errutil.Invalid("Folder name must be 255 or fewer characters", "name")
	}
	if !models.ValidName(b.Name) {
		return errutil.Invalid(models.InvalidNameMessage, "name")
	}
	if b.Description != nil && len(*b.Description) > 255 {
		return errutil.Invalid("Folder description must be 255 or fewer characters", "description")
	}
	b.Path = normalizePath(b.Path)
	return nil
}

// normalizePath is prefixWithSlash + removeTrailingSlash on a trimmed path, "/" when absent.
func normalizePath(p string) string {
	p = strings.TrimSpace(p)
	if p == "" {
		return "/"
	}
	if !strings.HasPrefix(p, "/") {
		p = "/" + p
	}
	if len(p) > 1 {
		p = strings.TrimSuffix(p, "/")
	}
	return p
}

type deleteBody struct {
	Environment string `json:"environment" validate:"required" doc:"The slug of the environment."`
	Path        string `json:"path" doc:"The path of the parent folder." default:"/"`
	ForceDelete bool   `json:"forceDelete" doc:"Delete the folder even when it contains secrets or folders."`
}

type listQuery struct {
	Environment        string  `query:"environment" validate:"required" doc:"The slug of the environment."`
	Path               string  `query:"path" doc:"The path to list folders from."`
	Recursive          bool    `query:"recursive" default:"false" doc:"List every folder below the path."`
	LastSecretModified *string `query:"lastSecretModified" doc:"Only folders whose secrets changed at or after this time."`
}

func (q listQuery) input(projectID string) (service.ListInput, error) {
	in := service.ListInput{ProjectID: projectID, Environment: strings.TrimSpace(q.Environment), Path: normalizePath(q.Path), Recursive: q.Recursive}
	if q.LastSecretModified != nil {
		t, err := time.Parse(time.RFC3339Nano, strings.TrimSpace(*q.LastSecretModified))
		if err != nil {
			return in, errutil.Invalid("Invalid datetime", "lastSecretModified")
		}
		in.LastSecretModified = &t
	}
	return in, nil
}

type (
	folderRes struct {
		Folder FolderWithPath `json:"folder"`
	}
	deletedRes struct {
		Folder Folder `json:"folder"`
	}
	listRes struct {
		Folders []ListedFolder `json:"folders"`
	}
	detailRes struct {
		Folder FolderDetail `json:"folder"`
	}
	getReq struct {
		ID string `path:"id" doc:"The ID of the folder."`
	}
)

func (h *Handler) create(ctx context.Context, projectID string, b folderBody) (*folderRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	created, err := h.svc.Create(ctx, actor, service.CreateInput{
		ProjectID: projectID, Environment: b.Environment, Name: b.Name, Path: b.Path, Description: b.Description,
	})
	if err != nil {
		return nil, err
	}
	metadata := map[string]any{"environment": b.Environment, "folderId": created.Folder.ID(), "folderName": created.Folder.Name(), "folderPath": b.Path}
	if b.Description != nil && *b.Description != "" {
		metadata["description"] = *b.Description
	}
	h.audit.Record(ctx, actor, projectID, audit.EventTypeCreateFolder, metadata)
	return &folderRes{Folder: FolderWithPath{Folder: toFolder(created.Folder), Path: created.Path}}, nil
}

func (h *Handler) update(ctx context.Context, projectID, folderID string, b folderBody) (*folderRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	updated, err := h.svc.Update(ctx, actor, service.UpdateInput{
		ProjectID: projectID, Environment: b.Environment, Path: b.Path, IDOrName: folderID, Name: b.Name, Description: b.Description,
	})
	if err != nil {
		return nil, err
	}
	h.audit.Record(ctx, actor, projectID, audit.EventTypeUpdateFolder, map[string]any{
		"environment": b.Environment, "folderId": updated.Folder.ID(), "folderPath": b.Path,
		"newFolderName": updated.Folder.Name(), "oldFolderName": updated.OldName,
	})
	return &folderRes{Folder: FolderWithPath{Folder: toFolder(updated.Folder), Path: updated.Path}}, nil
}

func (h *Handler) delete(ctx context.Context, projectID, idOrName string, b deleteBody) (*deletedRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	environment, path := strings.TrimSpace(b.Environment), normalizePath(b.Path)
	deleted, err := h.svc.Delete(ctx, actor, service.DeleteInput{
		ProjectID: projectID, Environment: environment, Path: path, IDOrName: idOrName, Force: b.ForceDelete,
	})
	if err != nil {
		return nil, err
	}
	h.audit.Record(ctx, actor, projectID, audit.EventTypeDeleteFolder, map[string]any{
		"environment": environment, "folderId": deleted.ID(), "folderPath": path, "folderName": deleted.Name(),
	})
	return &deletedRes{Folder: toFolder(deleted)}, nil
}

func (h *Handler) list(ctx context.Context, in service.ListInput) (*listRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	found, err := h.svc.List(ctx, actor, in)
	if err != nil {
		return nil, err
	}
	res := &listRes{Folders: make([]ListedFolder, len(found))}
	for i, l := range found {
		res.Folders[i] = ListedFolder{Folder: toFolder(l.Folder), RelativePath: l.RelativePath}
	}
	return res, nil
}

func (h *Handler) get(ctx context.Context, req *getReq) (*detailRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	id, err := uuid.Parse(req.ID)
	if err != nil {
		return nil, errutil.NotFound("Folder with ID '%s' not found", req.ID)
	}
	d, err := h.svc.Get(ctx, actor, id)
	if err != nil {
		return nil, err
	}
	return &detailRes{Folder: FolderDetail{
		Folder:      toFolder(d.Folder),
		Environment: FolderEnvironment{EnvID: d.Environment.ID, EnvName: d.Environment.Name, EnvSlug: d.Environment.Slug},
		Path:        d.Path, ProjectID: d.Environment.ProjectID,
	}}, nil
}

type batchFolder struct {
	ID string `json:"id" validate:"required" doc:"The ID of the folder to update."`
	folderBody
}

type batchBody struct {
	ProjectID   string        `json:"projectId" doc:"The ID of the project where the folder exists."`
	ProjectSlug string        `json:"projectSlug" doc:"The slug of the project where the folder exists."`
	Folders     []batchFolder `json:"folders" validate:"required,min=1,dive"`
}

func (b *batchBody) validate() error {
	b.ProjectID, b.ProjectSlug = strings.TrimSpace(b.ProjectID), strings.TrimSpace(b.ProjectSlug)
	for i := range b.Folders {
		if err := b.Folders[i].validate(); err != nil {
			return err
		}
	}
	return nil
}

type batchReq struct {
	Body batchBody
}

type batchRes struct {
	Folders []Folder `json:"folders"`
}

func (h *Handler) updateBatch(ctx context.Context, req *batchReq) (*batchRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	in := service.UpdateManyInput{ProjectID: req.Body.ProjectID, ProjectSlug: req.Body.ProjectSlug}
	for _, f := range req.Body.Folders {
		in.Folders = append(in.Folders, service.BatchEntry{
			Environment: f.Environment, Path: f.Path, IDOrName: f.ID, Name: f.Name, Description: f.Description,
		})
	}
	updated, err := h.svc.UpdateMany(ctx, actor, in)
	if err != nil {
		return nil, err
	}
	res := &batchRes{Folders: make([]Folder, 0, len(updated.NewFolders))}
	for i, f := range updated.NewFolders {
		old := updated.OldFolders[i]
		h.audit.Record(ctx, actor, updated.ProjectID, audit.EventTypeUpdateFolder, map[string]any{
			"environment": old.EnvID(), "folderId": old.ID(), "folderPath": req.Body.Folders[i].Path,
			"newFolderName": f.Name(), "oldFolderName": old.Name(),
		})
		res.Folders = append(res.Folders, toFolder(f))
	}
	return res, nil
}

var everyAuth = route.Auth(auth.AuthModeJWT, auth.AuthModeAPIKey, auth.AuthModeServiceToken, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)

var tags = []string{"Folders"}
