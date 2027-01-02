// Package handler exposes secret imports over HTTP.
// Spec: backend/src/server/routes/v2/secret-import-router.ts and v1/deprecated-secret-import-router.ts.
package handler

import (
	"context"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretimport/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretimport/service"
	"github.com/infisical/api/internal/domain/secretsmanager/secretimport/store"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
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

type ImportEnv struct {
	Name      string    `json:"name"`
	Slug      string    `json:"slug"`
	ID        uuid.UUID `json:"id"`
	ProjectID string    `json:"projectId,omitempty"`
}

// SecretImport is SecretImportsSchema with importEnv replaced by the source environment.
type SecretImport struct {
	ID                   uuid.UUID  `json:"id"`
	Version              int        `json:"version"`
	ImportPath           string     `json:"importPath"`
	Position             int        `json:"position"`
	CreatedAt            time.Time  `json:"createdAt"`
	UpdatedAt            time.Time  `json:"updatedAt"`
	FolderID             uuid.UUID  `json:"folderId"`
	IsReplication        *bool      `json:"isReplication"`
	IsReplicationSuccess *bool      `json:"isReplicationSuccess"`
	ReplicationStatus    *string    `json:"replicationStatus"`
	LastReplicated       *time.Time `json:"lastReplicated"`
	IsReserved           *bool      `json:"isReserved"`
	ImportEnv            ImportEnv  `json:"importEnv"`
}

func toWire(imp *models.Import, source ImportEnv) SecretImport {
	r := imp.Record()
	version := 1
	if r.Version != nil {
		version = *r.Version
	}
	return SecretImport{
		ID: r.ID, Version: version, ImportPath: r.ImportPath, Position: r.Position, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
		FolderID: r.FolderID, IsReplication: r.IsReplication, IsReplicationSuccess: r.IsReplicationSuccess,
		ReplicationStatus: r.ReplicationStatus, LastReplicated: r.LastReplicated, IsReserved: r.IsReserved, ImportEnv: source,
	}
}

func fromEnv(env service.Environment) ImportEnv {
	return ImportEnv{Name: env.Name, Slug: env.Slug, ID: env.ID, ProjectID: env.ProjectID}
}

// legacy is the v1 shape, whose importEnv has no projectId.
func (s SecretImport) legacy() SecretImport {
	s.ImportEnv.ProjectID = ""
	return s
}

func (m *Message) legacy() *Message {
	if m != nil {
		m.SecretImport = m.SecretImport.legacy()
	}
	return m
}

func fromSource(src store.SourceEnv) ImportEnv {
	return ImportEnv{Name: src.Name, Slug: src.Slug, ID: src.ID, ProjectID: src.ProjectID}
}

// canonicalPath is canonicalizeSecretPath, applied to create and update paths.
func canonicalPath(p string) string { return models.CanonicalPath(strings.TrimSpace(p)) }

// trimmedPath is removeTrailingSlash, applied to delete and list paths.
func trimmedPath(p string) string {
	p = strings.TrimSpace(p)
	if p == "" {
		p = "/"
	}
	if p == "/" {
		return p
	}
	return strings.TrimSuffix(p, "/")
}

func pathOrRoot(p *string) string {
	if p == nil {
		return "/"
	}
	return *p
}

// parseID maps an id that is not a UUID to one no import has, so lookups answer as for a missing import.
func parseID(raw string) uuid.UUID {
	id, err := uuid.Parse(strings.TrimSpace(raw))
	if err != nil {
		return uuid.Nil
	}
	return id
}

func validatePath(p, field string) error {
	if len(strings.TrimSpace(p)) > 1000 {
		return errutil.Invalid("String must contain at most 1000 character(s)", field)
	}
	return nil
}

type Message struct {
	Message      string       `json:"message"`
	SecretImport SecretImport `json:"secretImport"`
}

type createInput struct {
	ProjectID     string
	Environment   string
	Path          *string
	Import        importBody
	IsReplication bool
}

type importBody struct {
	SourceProjectID *string `json:"sourceProjectId,omitempty"`
	Environment     string  `json:"environment" validate:"required"`
	Path            string  `json:"path" validate:"required"`
}

func (h *Handler) create(ctx context.Context, in createInput) (*Message, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	dest := canonicalPath(pathOrRoot(in.Path))
	sourceProject := ""
	if in.Import.SourceProjectID != nil {
		sourceProject = strings.TrimSpace(*in.Import.SourceProjectID)
	}
	res, err := h.svc.Create(ctx, actor, service.CreateInput{
		ProjectID: strings.TrimSpace(in.ProjectID), Environment: strings.TrimSpace(in.Environment), Path: dest,
		SourceProjectID: sourceProject, SourceEnvironment: strings.TrimSpace(in.Import.Environment),
		SourcePath: canonicalPath(in.Import.Path), IsReplication: in.IsReplication,
	})
	if err != nil {
		return nil, err
	}
	wire := toWire(res.Import, fromEnv(res.Source))
	h.audit.Record(ctx, actor, in.ProjectID, audit.EventTypeCreateSecretImport, map[string]any{
		"secretImportId": wire.ID, "folderId": wire.FolderID, "importFromSecretPath": wire.ImportPath,
		"importFromEnvironment": wire.ImportEnv.Slug, "importToEnvironment": in.Environment, "importToSecretPath": dest,
	})
	return &Message{Message: "Successfully created secret import", SecretImport: wire}, nil
}

type updateInput struct {
	ID          string
	ProjectID   string
	Environment string
	Path        *string
	Import      updateImportBody
}

type updateImportBody struct {
	Environment *string `json:"environment,omitempty"`
	Path        *string `json:"path,omitempty"`
	Position    *int    `json:"position,omitempty"`
}

func (h *Handler) update(ctx context.Context, in updateInput) (*Message, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	dest := canonicalPath(pathOrRoot(in.Path))
	var sourceEnv, sourcePath *string
	if in.Import.Environment != nil {
		v := strings.TrimSpace(*in.Import.Environment)
		sourceEnv = &v
	}
	if in.Import.Path != nil && strings.TrimSpace(*in.Import.Path) != "" {
		v := canonicalPath(*in.Import.Path)
		sourcePath = &v
	}
	res, err := h.svc.Update(ctx, actor, service.UpdateInput{
		ID: parseID(in.ID), ProjectID: strings.TrimSpace(in.ProjectID), Environment: strings.TrimSpace(in.Environment), Path: dest,
		SourceEnvironment: sourceEnv, SourcePath: sourcePath, Position: in.Import.Position,
	})
	if err != nil {
		return nil, err
	}
	wire := toWire(res.Import, fromEnv(res.Source))
	h.audit.Record(ctx, actor, in.ProjectID, audit.EventTypeUpdateSecretImport, map[string]any{
		"secretImportId": wire.ID, "folderId": wire.FolderID, "position": wire.Position,
		"importToEnvironment": in.Environment, "importToSecretPath": dest,
	})
	return &Message{Message: "Successfully updated secret import", SecretImport: wire}, nil
}

type deleteInput struct {
	ID          string
	ProjectID   string
	Environment string
	Path        *string
}

func (h *Handler) delete(ctx context.Context, in deleteInput) (*Message, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	dest := trimmedPath(pathOrRoot(in.Path))
	res, err := h.svc.Delete(ctx, actor, service.DeleteInput{
		ID: parseID(in.ID), ProjectID: strings.TrimSpace(in.ProjectID), Environment: strings.TrimSpace(in.Environment), Path: dest,
	})
	if err != nil {
		return nil, err
	}
	wire := toWire(res.Import, fromEnv(res.Source))
	h.audit.Record(ctx, actor, in.ProjectID, audit.EventTypeDeleteSecretImport, map[string]any{
		"secretImportId": wire.ID, "folderId": wire.FolderID, "importFromEnvironment": wire.ImportEnv.Slug,
		"importFromSecretPath": wire.ImportPath, "importToEnvironment": in.Environment, "importToSecretPath": dest,
	})
	return &Message{Message: "Successfully deleted secret import", SecretImport: wire}, nil
}

type ListedImport struct {
	SecretImport
	SourceProjectName *string `json:"sourceProjectName,omitempty"`
}

type ListResponse struct {
	Message       string         `json:"message"`
	SecretImports []ListedImport `json:"secretImports"`
}

func (h *Handler) list(ctx context.Context, projectID, environment string, path *string, legacy bool) (*ListResponse, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	projectID, environment = strings.TrimSpace(projectID), strings.TrimSpace(environment)
	listed, err := h.svc.List(ctx, actor, service.ListInput{ProjectID: projectID, Environment: environment, Path: trimmedPath(pathOrRoot(path))})
	if err != nil {
		return nil, err
	}
	out := make([]ListedImport, 0, len(listed))
	for _, l := range listed {
		item := ListedImport{SecretImport: toWire(l.Import, fromSource(l.Source)), SourceProjectName: l.Source.ProjectName}
		if legacy {
			item = ListedImport{SecretImport: item.SecretImport.legacy()}
		}
		out = append(out, item)
	}
	var folderID any
	if len(out) > 0 {
		folderID = out[0].FolderID
	}
	h.audit.Record(ctx, actor, projectID, audit.EventTypeGetSecretImports, map[string]any{
		"environment": environment, "folderId": folderID, "numberOfImports": len(out),
	})
	return &ListResponse{Message: "Successfully fetched secret imports", SecretImports: out}, nil
}

type DestinationEnv struct {
	ID   uuid.UUID `json:"id"`
	Name string    `json:"name"`
	Slug string    `json:"slug"`
}

type LocatedImport struct {
	SecretImport
	Environment DestinationEnv `json:"environment"`
	ProjectID   string         `json:"projectId"`
	SecretPath  string         `json:"secretPath"`
}

type GetResponse struct {
	SecretImport LocatedImport `json:"secretImport"`
}

func (h *Handler) get(ctx context.Context, rawID string) (*GetResponse, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	res, err := h.svc.Get(ctx, actor, parseID(rawID))
	if err != nil {
		return nil, err
	}
	env := res.Folder.Environment
	wire := LocatedImport{
		SecretImport: toWire(res.Import, fromEnv(res.Source)),
		Environment:  DestinationEnv{ID: env.ID, Name: env.Name, Slug: env.Slug},
		ProjectID:    env.ProjectID, SecretPath: res.Folder.Path,
	}
	h.audit.Record(ctx, actor, env.ProjectID, audit.EventTypeGetSecretImport, map[string]any{
		"secretImportId": wire.ID, "folderId": wire.FolderID,
	})
	return &GetResponse{SecretImport: wire}, nil
}
