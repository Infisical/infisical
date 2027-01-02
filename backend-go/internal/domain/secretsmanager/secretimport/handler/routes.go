package handler

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

var tags = []string{"Secret Imports"}

var everyAuth = route.Auth(
	auth.AuthModeJWT,
	auth.AuthModeAPIKey,
	auth.AuthModeServiceToken,
	auth.AuthModeIdentityAccessToken,
	auth.AuthModeOAuth,
)

var (
	errResyncNotImplemented        = errutil.NotImplemented("Resyncing secret replication is not implemented yet")
	errLegacySecretsNotImplemented = errutil.NotImplemented("Reading encrypted secrets from imports of legacy projects is not implemented yet")
)

type (
	createBody struct {
		Environment   string     `json:"environment" validate:"required" doc:"The slug of the environment to import into."`
		Path          *string    `json:"path" doc:"The path to import into."`
		Import        importBody `json:"import" validate:"required"`
		IsReplication bool       `json:"isReplication" doc:"When true, secrets from the source will be automatically sent to the destination."`
	}
	updateBody struct {
		Environment string           `json:"environment" validate:"required" doc:"The slug of the environment where the import is located."`
		Path        *string          `json:"path" doc:"The path of the folder where the import is located."`
		Import      updateImportBody `json:"import" validate:"required"`
	}
	deleteBody struct {
		Environment string  `json:"environment" validate:"required" doc:"The slug of the environment where the import is located."`
		Path        *string `json:"path" doc:"The path of the folder where the import is located."`
	}

	createReq struct {
		Body struct {
			ProjectID string `json:"projectId" validate:"required" doc:"The ID of the project you are working in."`
			createBody
		}
	}
	updateReq struct {
		ID   string `path:"secretImportId" doc:"The ID of the secret import to update."`
		Body struct {
			ProjectID string `json:"projectId" validate:"required" doc:"The ID of the project where the import is located."`
			updateBody
		}
	}
	deleteReq struct {
		ID   string `path:"secretImportId" doc:"The ID of the secret import to delete."`
		Body struct {
			ProjectID string `json:"projectId" validate:"required" doc:"The ID of the project where the import is located."`
			deleteBody
		}
	}
	listReq struct {
		ProjectID   string  `query:"projectId" validate:"required" doc:"The ID of the project to list secret imports from."`
		Environment string  `query:"environment" validate:"required" doc:"The slug of the environment to list secret imports from."`
		Path        *string `query:"path" doc:"The path to list secret imports from."`
	}
	getReq struct {
		ID string `path:"secretImportId" doc:"The ID of the secret import to fetch."`
	}

	legacyCreateReq struct {
		Body struct {
			WorkspaceID string `json:"workspaceId" validate:"required" doc:"The ID of the project you are working in."`
			createBody
		}
	}
	legacyUpdateReq struct {
		ID   string `path:"secretImportId" doc:"The ID of the secret import to update."`
		Body struct {
			WorkspaceID string `json:"workspaceId" validate:"required" doc:"The ID of the project where the import is located."`
			updateBody
		}
	}
	legacyDeleteReq struct {
		ID   string `path:"secretImportId" doc:"The ID of the secret import to delete."`
		Body struct {
			WorkspaceID string `json:"workspaceId" validate:"required" doc:"The ID of the project where the import is located."`
			deleteBody
		}
	}
	legacyListReq struct {
		WorkspaceID string  `query:"workspaceId" validate:"required" doc:"The ID of the project to list secret imports from."`
		Environment string  `query:"environment" validate:"required" doc:"The slug of the environment to list secret imports from."`
		Path        *string `query:"path" doc:"The path to list secret imports from."`
	}
)

type MessageOnly struct {
	Message string `json:"message"`
}

func (b createBody) validate() error {
	if b.Path != nil {
		if err := validatePath(*b.Path, "path"); err != nil {
			return err
		}
	}
	return validatePath(b.Import.Path, "import.path")
}

func (b updateBody) validate() error {
	if b.Path != nil {
		if err := validatePath(*b.Path, "path"); err != nil {
			return err
		}
	}
	if b.Import.Path != nil {
		return validatePath(*b.Import.Path, "import.path")
	}
	return nil
}

func (b createBody) input(projectID string) createInput {
	return createInput{ProjectID: projectID, Environment: b.Environment, Path: b.Path, Import: b.Import, IsReplication: b.IsReplication}
}

func (b updateBody) input(id, projectID string) updateInput {
	return updateInput{ID: id, ProjectID: projectID, Environment: b.Environment, Path: b.Path, Import: b.Import}
}

func (b deleteBody) input(id, projectID string) deleteInput {
	return deleteInput{ID: id, ProjectID: projectID, Environment: b.Environment, Path: b.Path}
}

// RegisterV2 mounts the routes; the caller supplies the /api/v2/secret-imports prefix.
func (h *Handler) RegisterV2(r *route.Router) {
	route.Register(r, route.Route[createReq, Message]{
		Method: http.MethodPost, Path: "/", OperationID: "createSecretImport", Tags: tags,
		RateLimit: route.SecretsLimit, Auth: everyAuth,
		Validate: func(_ context.Context, req *createReq) error { return req.Body.validate() },
		Handler: func(ctx context.Context, req *createReq) (*Message, error) {
			return h.create(ctx, req.Body.input(req.Body.ProjectID))
		},
	})
	route.Register(r, route.Route[updateReq, Message]{
		Method: http.MethodPatch, Path: "/{secretImportId}", OperationID: "updateSecretImport", Tags: tags,
		RateLimit: route.SecretsLimit, Auth: everyAuth,
		Validate: func(_ context.Context, req *updateReq) error { return req.Body.validate() },
		Handler: func(ctx context.Context, req *updateReq) (*Message, error) {
			return h.update(ctx, req.Body.input(req.ID, req.Body.ProjectID))
		},
	})
	route.Register(r, route.Route[deleteReq, Message]{
		Method: http.MethodDelete, Path: "/{secretImportId}", OperationID: "deleteSecretImport", Tags: tags,
		RateLimit: route.SecretsLimit, Auth: everyAuth,
		Handler: func(ctx context.Context, req *deleteReq) (*Message, error) {
			return h.delete(ctx, req.Body.input(req.ID, req.Body.ProjectID))
		},
	})
	route.Register(r, route.Route[getReq, MessageOnly]{
		Method: http.MethodPost, Path: "/{secretImportId}/replication-resync", OperationID: "resyncSecretImportReplication", Tags: tags,
		RateLimit: route.SecretsLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth),
		Handler: func(context.Context, *getReq) (*MessageOnly, error) { return nil, errResyncNotImplemented },
	})
	route.Register(r, route.Route[listReq, ListResponse]{
		Method: http.MethodGet, Path: "/", OperationID: "listSecretImports", Tags: tags,
		RateLimit: route.ReadLimit, Auth: everyAuth,
		Handler: func(ctx context.Context, req *listReq) (*ListResponse, error) {
			return h.list(ctx, req.ProjectID, req.Environment, req.Path, false)
		},
	})
	route.Register(r, route.Route[importedReq, ImportedResponse]{
		Method: http.MethodGet, Path: "/secrets", OperationID: "getRawSecretsFromImports", Tags: tags,
		RateLimit: route.SecretsLimit, Auth: everyAuth,
		Handler: func(ctx context.Context, req *importedReq) (*ImportedResponse, error) {
			return h.importedSecrets(ctx, req.ProjectID, req.Environment, req.Path)
		},
	})
	route.Register(r, route.Route[getReq, GetResponse]{
		Method: http.MethodGet, Path: "/{secretImportId}", OperationID: "getSecretImport", Tags: tags,
		RateLimit: route.ReadLimit, Auth: everyAuth,
		Handler: func(ctx context.Context, req *getReq) (*GetResponse, error) { return h.get(ctx, req.ID) },
	})
}

// RegisterV1 mounts the deprecated routes, which name the project workspaceId; the caller supplies
// the /api/v1/secret-imports prefix.
func (h *Handler) RegisterV1(r *route.Router) {
	route.Register(r, route.Route[legacyCreateReq, Message]{
		Method: http.MethodPost, Path: "/", Tags: tags, RateLimit: route.SecretsLimit, Auth: everyAuth,
		Validate: func(_ context.Context, req *legacyCreateReq) error { return req.Body.validate() },
		Handler: func(ctx context.Context, req *legacyCreateReq) (*Message, error) {
			res, err := h.create(ctx, req.Body.input(req.Body.WorkspaceID))
			return res.legacy(), err
		},
	})
	route.Register(r, route.Route[legacyUpdateReq, Message]{
		Method: http.MethodPatch, Path: "/{secretImportId}", Tags: tags, RateLimit: route.SecretsLimit, Auth: everyAuth,
		Validate: func(_ context.Context, req *legacyUpdateReq) error { return req.Body.validate() },
		Handler: func(ctx context.Context, req *legacyUpdateReq) (*Message, error) {
			res, err := h.update(ctx, req.Body.input(req.ID, req.Body.WorkspaceID))
			return res.legacy(), err
		},
	})
	route.Register(r, route.Route[legacyDeleteReq, Message]{
		Method: http.MethodDelete, Path: "/{secretImportId}", Tags: tags, RateLimit: route.SecretsLimit, Auth: everyAuth,
		Handler: func(ctx context.Context, req *legacyDeleteReq) (*Message, error) {
			res, err := h.delete(ctx, req.Body.input(req.ID, req.Body.WorkspaceID))
			return res.legacy(), err
		},
	})
	route.Register(r, route.Route[getReq, MessageOnly]{
		Method: http.MethodPost, Path: "/{secretImportId}/replication-resync", Tags: tags,
		RateLimit: route.SecretsLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth),
		Handler: func(context.Context, *getReq) (*MessageOnly, error) { return nil, errResyncNotImplemented },
	})
	route.Register(r, route.Route[legacyListReq, ListResponse]{
		Method: http.MethodGet, Path: "/", Tags: tags, RateLimit: route.ReadLimit, Auth: everyAuth,
		Handler: func(ctx context.Context, req *legacyListReq) (*ListResponse, error) {
			return h.list(ctx, req.WorkspaceID, req.Environment, req.Path, true)
		},
	})
	route.Register(r, route.Route[route.Empty, route.Empty]{
		Method: http.MethodGet, Path: "/secrets", Tags: tags, RateLimit: route.SecretsLimit, Auth: everyAuth,
		Handler: func(context.Context, *route.Empty) (*route.Empty, error) { return nil, errLegacySecretsNotImplemented },
	})
	route.Register(r, route.Route[legacyImportedReq, ImportedResponse]{
		Method: http.MethodGet, Path: "/secrets/raw", Tags: tags, RateLimit: route.SecretsLimit, Auth: everyAuth,
		Handler: func(ctx context.Context, req *legacyImportedReq) (*ImportedResponse, error) {
			return h.importedSecrets(ctx, req.WorkspaceID, req.Environment, req.Path)
		},
	})
	route.Register(r, route.Route[getReq, GetResponse]{
		Method: http.MethodGet, Path: "/{secretImportId}", Tags: tags, RateLimit: route.ReadLimit, Auth: everyAuth,
		Handler: func(ctx context.Context, req *getReq) (*GetResponse, error) {
			res, err := h.get(ctx, req.ID)
			if res != nil {
				res.SecretImport.SecretImport = res.SecretImport.SecretImport.legacy()
			}
			return res, err
		},
	})
}
