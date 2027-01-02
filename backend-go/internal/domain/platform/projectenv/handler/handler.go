// Package handler exposes project environments over HTTP.
// Spec: backend/src/server/routes/v1/project-env-router.ts and deprecated-project-env-router.ts.
//
// The deprecated /workspace routes differ from the current ones in three ways: the response names
// the project `workspace`, a delete always removes the environment at once, and there is no
// restore.
package handler

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/projectenv/models"
	"github.com/infisical/api/internal/domain/platform/projectenv/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// Audit records the audit log of an environment read or change.
type Audit interface {
	EnvironmentRead(ctx context.Context, actor *auth.Identity, env *models.Environment)
	EnvironmentCreated(ctx context.Context, actor *auth.Identity, env *models.Environment)
	EnvironmentUpdated(ctx context.Context, actor *auth.Identity, env, old *models.Environment)
	EnvironmentDeleted(ctx context.Context, actor *auth.Identity, env *models.Environment, hardDelete bool)
	EnvironmentRestored(ctx context.Context, actor *auth.Identity, env *models.Environment)
}

// Telemetry records product analytics events.
type Telemetry interface {
	EnvironmentCreated(ctx context.Context, actor *auth.Identity, env *models.Environment)
	EnvironmentUpdated(ctx context.Context, actor *auth.Identity, env *models.Environment)
	EnvironmentDeleted(ctx context.Context, actor *auth.Identity, env *models.Environment)
}

type Handler struct {
	svc       *service.Service
	audit     Audit
	telemetry Telemetry
}

func New(svc *service.Service, audit Audit, telemetry Telemetry) *Handler {
	return &Handler{svc: svc, audit: audit, telemetry: telemetry}
}

// Environment is the wire shape (ProjectEnvironmentsSchema).
type Environment struct {
	ID                  uuid.UUID  `json:"id"`
	Name                string     `json:"name"`
	Slug                string     `json:"slug"`
	Position            int        `json:"position"`
	ProjectID           string     `json:"projectId"`
	CreatedAt           time.Time  `json:"createdAt"`
	UpdatedAt           time.Time  `json:"updatedAt"`
	DeleteAfter         *time.Time `json:"deleteAfter"`
	SoftDeletedAt       *time.Time `json:"softDeletedAt"`
	DeletedByUserID     *uuid.UUID `json:"deletedByUserId"`
	DeletedByIdentityID *uuid.UUID `json:"deletedByIdentityId"`
}

func toEnvironment(env *models.Environment) Environment {
	rec := env.Record()
	return Environment{
		ID: rec.ID, Name: rec.Name, Slug: rec.Slug, Position: rec.Position, ProjectID: rec.ProjectID,
		CreatedAt: rec.CreatedAt, UpdatedAt: rec.UpdatedAt, DeleteAfter: rec.DeleteAfter, SoftDeletedAt: rec.SoftDeletedAt,
		DeletedByUserID: rec.DeletedByUserID, DeletedByIdentityID: rec.DeletedByIdentityID,
	}
}

type (
	getByIDReq struct {
		// ProjectID is unused: the environment decides the project.
		ProjectID string    `path:"projectId" doc:"The ID of the project the environment belongs to."`
		EnvID     uuid.UUID `path:"envId" doc:"The ID of the environment to get."`
	}
	getBySlugReq struct {
		ProjectID string `path:"projectId" doc:"The ID of the project the environment belongs to."`
		EnvSlug   string `path:"envSlug" doc:"The slug of the environment to get."`
	}
	environmentRes struct {
		Environment Environment `json:"environment"`
	}

	createBody struct {
		Name     string `json:"name" doc:"The name of the environment to create."`
		Position *int   `json:"position" validate:"omitempty,min=1" doc:"The position of the environment. The lowest number will be displayed as the first environment."`
		Slug     string `json:"slug" doc:"The slug of the environment to create."`
	}
	createReq struct {
		ProjectID string `path:"projectId" doc:"The ID of the project to create the environment in."`
		Body      createBody
	}

	updateBody struct {
		Slug     *string `json:"slug" doc:"The new slug of the environment."`
		Name     *string `json:"name" doc:"The new name of the environment."`
		Position *int    `json:"position" doc:"The new position of the environment. The lowest number will be displayed as the first environment."`
	}
	updateReq struct {
		ProjectID string    `path:"projectId" doc:"The ID of the project where the environment belongs to."`
		ID        uuid.UUID `path:"id" doc:"The ID of the environment to update."`
		Body      updateBody
	}

	deleteReq struct {
		ProjectID  string    `path:"projectId" doc:"The ID of the project where the environment belongs to."`
		ID         uuid.UUID `path:"id" doc:"The ID of the environment to delete."`
		HardDelete *string   `query:"hardDelete" enum:"true,false" validate:"omitempty,oneof=true false" doc:"Whether to delete the environment at once instead of scheduling its deletion."`
	}
	restoreReq struct {
		ProjectID string    `path:"projectId" doc:"The ID of the project where the environment belongs to."`
		ID        uuid.UUID `path:"id" doc:"The ID of the environment to restore."`
	}

	// changeRes is the current shape; deprecatedChangeRes names the project `workspace`.
	changeRes struct {
		Message     string      `json:"message"`
		ProjectID   string      `json:"projectId"`
		Environment Environment `json:"environment"`
	}
	deprecatedChangeRes struct {
		Message     string      `json:"message"`
		Workspace   string      `json:"workspace"`
		Environment Environment `json:"environment"`
	}
)

// validName is z.string().trim().min(1).max(255).
func validName(name *string) error {
	*name = strings.TrimSpace(*name)
	if *name == "" {
		return errutil.Invalid("String must contain at least 1 character(s)", "name")
	}
	if len(*name) > 255 {
		return errutil.Invalid("String must contain at most 255 character(s)", "name")
	}
	return nil
}

func validateCreate(_ context.Context, req *createReq) error {
	if err := validName(&req.Body.Name); err != nil {
		return err
	}
	return models.ValidateSlug(req.Body.Slug, "slug")
}

func validateUpdate(_ context.Context, req *updateReq) error {
	if req.Body.Name != nil {
		if err := validName(req.Body.Name); err != nil {
			return err
		}
	}
	if req.Body.Slug != nil {
		return models.ValidateSlug(*req.Body.Slug, "slug")
	}
	return nil
}

var (
	readAuth  = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	writeAuth = route.Auth(auth.AuthModeJWT, auth.AuthModeAPIKey, auth.AuthModeIdentityAccessToken)
	tags      = []string{"Environments"}
)

func (h *Handler) getByID(ctx context.Context, envID uuid.UUID) (*environmentRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	env, err := h.svc.GetByID(ctx, actor, envID)
	if err != nil {
		return nil, err
	}
	h.audit.EnvironmentRead(ctx, actor, env)
	return &environmentRes{Environment: toEnvironment(env)}, nil
}

func (h *Handler) create(ctx context.Context, req *createReq) (*models.Environment, *auth.Identity, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, nil, err
	}
	env, err := h.svc.Create(ctx, actor, service.CreateInput{
		ProjectID: req.ProjectID, Name: req.Body.Name, Slug: req.Body.Slug, Position: req.Body.Position,
	})
	if err != nil {
		return nil, nil, err
	}
	h.audit.EnvironmentCreated(ctx, actor, env)
	return env, actor, nil
}

func (h *Handler) update(ctx context.Context, req *updateReq) (*models.Environment, *auth.Identity, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, nil, err
	}
	env, old, err := h.svc.Update(ctx, actor, service.UpdateInput{
		ProjectID: req.ProjectID, ID: req.ID, Name: req.Body.Name, Slug: req.Body.Slug, Position: req.Body.Position,
	})
	if err != nil {
		return nil, nil, err
	}
	h.audit.EnvironmentUpdated(ctx, actor, env, old)
	return env, actor, nil
}

func (h *Handler) delete(ctx context.Context, projectID string, id uuid.UUID, hardDelete bool) (*models.Environment, *auth.Identity, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, nil, err
	}
	env, err := h.svc.Delete(ctx, actor, service.DeleteInput{ProjectID: projectID, ID: id, HardDelete: hardDelete})
	if err != nil {
		return nil, nil, err
	}
	h.audit.EnvironmentDeleted(ctx, actor, env, hardDelete)
	return env, actor, nil
}

// Register mounts the current routes; the caller mounts them under /api/v1/projects.
func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[getByIDReq, environmentRes]{
		Method: http.MethodGet, Path: "/{projectId}/environments/{envId}",
		OperationID: "getEnvironmentById", Tags: tags, RateLimit: route.ReadLimit, Auth: readAuth,
		Handler: func(ctx context.Context, req *getByIDReq) (*environmentRes, error) { return h.getByID(ctx, req.EnvID) },
	})

	route.Register(r, route.Route[getBySlugReq, environmentRes]{
		Method: http.MethodGet, Path: "/{projectId}/environments/slug/{envSlug}",
		OperationID: "getEnvironmentBySlug", Tags: tags, RateLimit: route.ReadLimit, Auth: readAuth,
		Validate: func(_ context.Context, req *getBySlugReq) error {
			return models.ValidateSlug(req.EnvSlug, "envSlug")
		},
		Handler: func(ctx context.Context, req *getBySlugReq) (*environmentRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			env, err := h.svc.GetBySlug(ctx, actor, req.ProjectID, req.EnvSlug)
			if err != nil {
				return nil, err
			}
			h.audit.EnvironmentRead(ctx, actor, env)
			return &environmentRes{Environment: toEnvironment(env)}, nil
		},
	})

	route.Register(r, route.Route[createReq, changeRes]{
		Method: http.MethodPost, Path: "/{projectId}/environments",
		OperationID: "createEnvironment", Tags: tags, RateLimit: route.WriteLimit, Auth: writeAuth,
		Validate: validateCreate,
		Handler: func(ctx context.Context, req *createReq) (*changeRes, error) {
			env, actor, err := h.create(ctx, req)
			if err != nil {
				return nil, err
			}
			h.telemetry.EnvironmentCreated(ctx, actor, env)
			return &changeRes{Message: "Successfully created new environment", ProjectID: req.ProjectID, Environment: toEnvironment(env)}, nil
		},
	})

	route.Register(r, route.Route[updateReq, changeRes]{
		Method: http.MethodPatch, Path: "/{projectId}/environments/{id}",
		OperationID: "updateEnvironment", Tags: tags, RateLimit: route.WriteLimit, Auth: writeAuth,
		Validate: validateUpdate,
		Handler: func(ctx context.Context, req *updateReq) (*changeRes, error) {
			env, actor, err := h.update(ctx, req)
			if err != nil {
				return nil, err
			}
			h.telemetry.EnvironmentUpdated(ctx, actor, env)
			return &changeRes{Message: "Successfully updated environment", ProjectID: req.ProjectID, Environment: toEnvironment(env)}, nil
		},
	})

	route.Register(r, route.Route[deleteReq, changeRes]{
		Method: http.MethodDelete, Path: "/{projectId}/environments/{id}",
		OperationID: "deleteEnvironment", Tags: tags, RateLimit: route.WriteLimit, Auth: writeAuth,
		Handler: func(ctx context.Context, req *deleteReq) (*changeRes, error) {
			hardDelete := req.HardDelete != nil && *req.HardDelete == "true"
			env, actor, err := h.delete(ctx, req.ProjectID, req.ID, hardDelete)
			if err != nil {
				return nil, err
			}
			h.telemetry.EnvironmentDeleted(ctx, actor, env)
			return &changeRes{Message: "Successfully deleted environment", ProjectID: req.ProjectID, Environment: toEnvironment(env)}, nil
		},
	})

	route.Register(r, route.Route[restoreReq, changeRes]{
		Method: http.MethodPost, Path: "/{projectId}/environments/{id}/restore",
		OperationID: "restoreEnvironment", Tags: tags, RateLimit: route.WriteLimit,
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Handler: func(ctx context.Context, req *restoreReq) (*changeRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			env, err := h.svc.Restore(ctx, actor, req.ProjectID, req.ID)
			if err != nil {
				return nil, err
			}
			h.audit.EnvironmentRestored(ctx, actor, env)
			return &changeRes{Message: "Successfully restored environment", ProjectID: req.ProjectID, Environment: toEnvironment(env)}, nil
		},
	})
}

type getByIDOnlyReq struct {
	EnvID uuid.UUID `path:"envId" doc:"The ID of the environment to get."`
}

// RegisterDeprecated mounts the deprecated routes; the caller mounts them under /api/v1/workspace.
// The TS routes declare no operationId.
func (h *Handler) RegisterDeprecated(r *route.Router) {
	route.Register(r, route.Route[getByIDReq, environmentRes]{
		Method: http.MethodGet, Path: "/{projectId}/environments/{envId}",
		Tags: tags, RateLimit: route.ReadLimit, Auth: readAuth,
		Handler: func(ctx context.Context, req *getByIDReq) (*environmentRes, error) { return h.getByID(ctx, req.EnvID) },
	})

	route.Register(r, route.Route[getByIDOnlyReq, environmentRes]{
		Method: http.MethodGet, Path: "/environments/{envId}",
		Tags: tags, RateLimit: route.ReadLimit, Auth: readAuth,
		Handler: func(ctx context.Context, req *getByIDOnlyReq) (*environmentRes, error) {
			return h.getByID(ctx, req.EnvID)
		},
	})

	route.Register(r, route.Route[createReq, deprecatedChangeRes]{
		Method: http.MethodPost, Path: "/{projectId}/environments",
		Tags: tags, RateLimit: route.WriteLimit, Auth: writeAuth,
		Validate: validateCreate,
		Handler: func(ctx context.Context, req *createReq) (*deprecatedChangeRes, error) {
			env, _, err := h.create(ctx, req)
			if err != nil {
				return nil, err
			}
			return &deprecatedChangeRes{Message: "Successfully created new environment", Workspace: req.ProjectID, Environment: toEnvironment(env)}, nil
		},
	})

	route.Register(r, route.Route[updateReq, deprecatedChangeRes]{
		Method: http.MethodPatch, Path: "/{projectId}/environments/{id}",
		Tags: tags, RateLimit: route.WriteLimit, Auth: writeAuth,
		Validate: validateUpdate,
		Handler: func(ctx context.Context, req *updateReq) (*deprecatedChangeRes, error) {
			env, _, err := h.update(ctx, req)
			if err != nil {
				return nil, err
			}
			return &deprecatedChangeRes{Message: "Successfully updated environment", Workspace: req.ProjectID, Environment: toEnvironment(env)}, nil
		},
	})

	route.Register(r, route.Route[restoreReq, deprecatedChangeRes]{
		Method: http.MethodDelete, Path: "/{projectId}/environments/{id}",
		Tags: tags, RateLimit: route.WriteLimit, Auth: writeAuth,
		Handler: func(ctx context.Context, req *restoreReq) (*deprecatedChangeRes, error) {
			env, _, err := h.delete(ctx, req.ProjectID, req.ID, true)
			if err != nil {
				return nil, err
			}
			return &deprecatedChangeRes{Message: "Successfully deleted environment", Workspace: req.ProjectID, Environment: toEnvironment(env)}, nil
		},
	})
}
