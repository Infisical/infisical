// Package handler declares the dashboard, secret access-list and secret request routes.
//
// Specs: backend/src/server/routes/v1/dashboard-router.ts, backend/src/ee/routes/v1/secret-router.ts
// and backend/src/server/routes/v1/secret-requests-router.ts.
//
// Every route here reads through a service another unit owns (secrets-crud for secrets and versions,
// secret-folders-imports for imports and folder moves, secret-approvals-sharing for secret requests).
// Until those services exist in Go, each route answers 501 with the service it waits for, so the
// paths, methods, auth, rate limits and operation IDs are already those of the TS routes.
package handler

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// Handler mounts the routes.
type Handler struct{}

// New returns the handler.
func New() *Handler { return &Handler{} }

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
	secretRequestIDReq struct {
		ID string `path:"id"`
	}
	secretRequestAssetReq struct {
		ID        string `path:"id"`
		AssetType string `path:"assetType" enum:"brand-logo,brand-favicon"`
	}
	setSecretRequestValueReq struct {
		ID   string `path:"id"`
		Body struct {
			SecretValue string `json:"secretValue"`
		}
	}
	listSecretRequestsReq struct {
		Offset int `query:"offset" default:"0" validate:"min=0,max=100"`
		Limit  int `query:"limit" default:"25" validate:"min=1,max=100"`
	}
	createSecretRequestReq struct {
		Body struct {
			Name       *string `json:"name" validate:"omitempty,max=50"`
			ExpiresIn  string  `json:"expiresIn"`
			AccessType string  `json:"accessType"`
		}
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
	pendingRoute[keyExistsReq](r, http.MethodGet, "/secrets/key-exists", "getSecretKeyExists", route.ReadLimit, route.Auth(auth.AuthModeJWT), true, secrets)
	pendingRoute[secretValueReq](r, http.MethodGet, "/secret-value", "getSecretValue", route.SecretsLimit, jwtOrOAuth, false, secrets)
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

// RegisterSecretRequests mounts the routes under /api/v1/shared-secrets/requests.
func (h *Handler) RegisterSecretRequests(r *route.Router) {
	const sharing = "secret sharing (secret-approvals-sharing)"
	jwt := route.Auth(auth.AuthModeJWT)
	pendingRoute[secretRequestIDReq](r, http.MethodGet, "/{id}", "getSecretRequest", route.ReadLimit, route.AuthSpec{}, false, sharing)
	pendingRoute[secretRequestAssetReq](r, http.MethodGet, "/{id}/branding/{assetType}", "getSecretRequestBrandingAsset", route.PublicEndpointLimit, route.AuthSpec{}, false, sharing)
	pendingRoute[setSecretRequestValueReq](r, http.MethodPost, "/{id}/set-value", "setSecretRequestValue", route.WriteLimit, route.AuthSpec{}, false, sharing)
	pendingRoute[secretRequestIDReq](r, http.MethodPost, "/{id}/reveal-value", "revealSecretRequestValue", route.WriteLimit, jwt, false, sharing)
	pendingRoute[secretRequestIDReq](r, http.MethodDelete, "/{id}", "deleteSecretRequest", route.WriteLimit, jwt, false, sharing)
	pendingRoute[listSecretRequestsReq](r, http.MethodGet, "/", "listSecretRequests", route.ReadLimit, jwt, false, sharing)
	pendingRoute[createSecretRequestReq](r, http.MethodPost, "/", "createSecretRequest", route.WriteLimit, jwt, false, sharing)
}
