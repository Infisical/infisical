// Package handler declares the dashboard and secret access-list routes.
//
// Specs: backend/src/server/routes/v1/dashboard-router.ts and backend/src/ee/routes/v1/secret-router.ts.
//
// Every route here reads through a service another unit owns (secrets-crud for secrets and versions,
// secret-folders-imports for imports and folder moves).
// Until those services exist in Go, each route answers 501 with the service it waits for, so the
// paths, methods, auth, rate limits and operation IDs are already those of the TS routes.
package handler

import (
	"context"
	"net/http"
	"net/url"
	"strings"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsdashboard/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsdashboard/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/fn"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// Handler mounts the routes.
type Handler struct{ svc *service.Service }

func New(svc *service.Service) *Handler { return &Handler{svc: svc} }

// pending is what a route returns until the service it calls is ported.
func pending(operationID, service string) error {
	return errutil.NotImplemented("%s is not implemented yet: it needs the %s service", operationID, service)
}

type (
	secretMetadataReq struct {
		ProjectID   string `query:"projectId"`
		Environment string `query:"environment"`
		SecretPath  string `query:"secretPath" default:"/"`
	}
	projectBodyReq struct {
		Body struct {
			ProjectID string `json:"projectId"`
		}
	}
	secretsByKeysReq struct {
		ProjectID   string `query:"projectId"`
		Environment string `query:"environment"`
		SecretPath  string `query:"secretPath" default:"/"`
		Keys        string `query:"keys"`
	}
	keyExistsReq struct {
		ProjectID    string `query:"projectId" validate:"required,max=64"`
		Environments string `query:"environments" validate:"max=4000"`
		SecretPath   string `query:"secretPath" default:"/" validate:"max=1000"`
		SecretKey    string `query:"secretKey" validate:"max=500"`
	}
	secretValueReq struct {
		ProjectID   string  `query:"projectId"`
		Environment string  `query:"environment"`
		SecretPath  string  `query:"secretPath" default:"/"`
		SecretKey   string  `query:"secretKey"`
		IsOverride  *string `query:"isOverride" enum:"true,false"`
	}
	secretImportsReq struct {
		ProjectID   string `query:"projectId"`
		Environment string `query:"environment"`
		Path        string `query:"path" default:"/"`
	}
	secretVersionsReq struct {
		SecretID string `path:"secretId"`
		Offset   int    `query:"offset"`
		Limit    int    `query:"limit" validate:"max=1000"`
	}
	secretVersionValueReq struct {
		SecretID string `path:"secretId"`
		Version  string `path:"version"`
	}
	folderMoveCheckReq struct {
		FolderID               string  `path:"folderId" validate:"uuid"`
		DestinationEnvironment *string `query:"destinationEnvironment"`
		DestinationPath        *string `query:"destinationPath"`
	}
	accessListReq struct {
		SecretName         string `path:"secretName"`
		ProjectID          string `query:"projectId"`
		Environment        string `query:"environment"`
		SecretPath         string `query:"secretPath" default:"/"`
		IncludeAllEntities string `query:"includeAllEntities" default:"false" enum:"true,false"`
	}
)

// pendingRoute declares a route that answers 501 until its service is ported.
func pendingRoute[Req any](r *route.Router, method, path, operationID string, limit route.RateLimit, authSpec route.AuthSpec, hidden bool, service string) {
	route.Register(r, route.Route[Req, route.Empty]{
		Method: method, Path: path, OperationID: operationID, RateLimit: limit, Auth: authSpec, Hidden: hidden,
		Handler: func(context.Context, *Req) (*route.Empty, error) { return nil, pending(operationID, service) },
	})
}

// RegisterDashboard mounts the routes under /api/v1/dashboard.
func (h *Handler) RegisterDashboard(r *route.Router) {
	jwtOrOAuth := route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth)
	const secrets, folders = "secrets (secrets-crud)", "secret folders and imports (secret-folders-imports)"
	pendingRoute[secretMetadataReq](r, http.MethodGet, "/accessible-secrets/metadata", "getAccessibleSecretMetadata", route.SecretsLimit, jwtOrOAuth, false, secrets)
	pendingRoute[projectBodyReq](r, http.MethodPost, "/secrets-by-metadata", "searchSecretsByMetadata", route.ReadLimit, jwtOrOAuth, false, secrets)
	pendingRoute[projectBodyReq](r, http.MethodPost, "/secrets-overview", "listProjectSecretsOverview", route.SecretsLimit, jwtOrOAuth, false, secrets)
	pendingRoute[projectBodyReq](r, http.MethodPost, "/secrets-details", "listProjectSecretsDetails", route.SecretsLimit, jwtOrOAuth, false, secrets)
	pendingRoute[projectBodyReq](r, http.MethodPost, "/secrets-deep-search", "deepSearchSecrets", route.SecretsLimit, jwtOrOAuth, false, secrets)
	pendingRoute[secretsByKeysReq](r, http.MethodGet, "/secrets-by-keys", "getSecretsByKeys", route.SecretsLimit, jwtOrOAuth, false, secrets)
	route.Register(r, route.Route[keyExistsReq, keyExistsRes]{
		Method: http.MethodGet, Path: "/secrets/key-exists", OperationID: "getSecretKeyExists", RateLimit: route.ReadLimit,
		Auth: route.Auth(auth.AuthModeJWT), Hidden: true,
		Validate: validateKeyExists,
		Handler:  h.keyExists,
	})
	route.Register(r, route.Route[secretValueReq, secretValueRes]{
		Method: http.MethodGet, Path: "/secret-value", OperationID: "getSecretValue", RateLimit: route.SecretsLimit, Auth: jwtOrOAuth,
		Handler: h.secretValue,
	})
	pendingRoute[secretImportsReq](r, http.MethodGet, "/secret-imports", "getSecretImports", route.SecretsLimit, jwtOrOAuth, false, folders)
	pendingRoute[secretVersionsReq](r, http.MethodGet, "/secret-versions/{secretId}", "listSecretVersions", route.ReadLimit, jwtOrOAuth, false, secrets)
	pendingRoute[secretVersionValueReq](r, http.MethodGet, "/secret-versions/{secretId}/value/{version}", "getSecretVersionValue", route.ReadLimit, jwtOrOAuth, false, secrets)
	pendingRoute[folderMoveCheckReq](r, http.MethodGet, "/folder/move-check/{folderId}", "checkFolderMoveCheck", route.ReadLimit, jwtOrOAuth, false, folders)
}

// RegisterSecretAccessList mounts the enterprise secret routes under /api/v1/secrets.
func (h *Handler) RegisterSecretAccessList(r *route.Router) {
	pendingRoute[accessListReq](r, http.MethodGet, "/{secretName}/access-list", "getSecretAccessList", route.ReadLimit,
		route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth), false, "secrets (secrets-crud)")
}

type secretValueRes struct {
	ValueOverride *string `json:"valueOverride,omitempty"`
	Value         *string `json:"value,omitempty"`
}

func (h *Handler) secretValue(ctx context.Context, req *secretValueReq) (*secretValueRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	personal := req.IsOverride != nil && *req.IsOverride == "true"
	secret, err := h.svc.SecretValue(ctx, actor, service.SecretQuery{
		ProjectID: strings.TrimSpace(req.ProjectID), Environment: strings.TrimSpace(req.Environment),
		SecretPath: fn.RemoveTrailingSlash(strings.TrimSpace(req.SecretPath)), SecretKey: strings.TrimSpace(req.SecretKey),
		Personal: personal,
	})
	if err != nil {
		return nil, err
	}
	if personal {
		return &secretValueRes{ValueOverride: &secret.Value}, nil
	}
	return &secretValueRes{Value: &secret.Value}, nil
}

type keyExistsRes struct {
	ExistingEnvironments []string `json:"existingEnvironments"`
}

func validateKeyExists(_ context.Context, req *keyExistsReq) error {
	if _, err := models.ParseEnvironmentList(decodeURIComponent(strings.TrimSpace(req.Environments))); err != nil {
		return err
	}
	return models.ValidateSecretName(strings.TrimSpace(req.SecretKey), "secretKey")
}

func (h *Handler) keyExists(ctx context.Context, req *keyExistsReq) (*keyExistsRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	environments, err := models.ParseEnvironmentList(decodeURIComponent(strings.TrimSpace(req.Environments)))
	if err != nil {
		return nil, err
	}
	existing, err := h.svc.SecretKeyEnvironments(ctx, actor, service.KeyQuery{
		ProjectID: strings.TrimSpace(req.ProjectID), Environments: environments,
		SecretPath: fn.RemoveTrailingSlash(strings.TrimSpace(req.SecretPath)), SecretKey: strings.TrimSpace(req.SecretKey),
	})
	if err != nil {
		return nil, err
	}
	return &keyExistsRes{ExistingEnvironments: existing}, nil
}

// decodeURIComponent mirrors the JS function: an invalid escape fails instead of passing through.
func decodeURIComponent(value string) string {
	decoded, err := url.PathUnescape(value)
	if err != nil {
		return value
	}
	return decoded
}
