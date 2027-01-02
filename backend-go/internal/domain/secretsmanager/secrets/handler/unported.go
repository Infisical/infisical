package handler

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// unported answers routes whose behavior is not ported yet with 501, so clients see a clear failure instead of a 404.
type unported struct {
	method, path, operationID string
	limit                     route.RateLimit
	auth                      route.AuthSpec
}

func (u unported) register(r *route.Router) {
	route.Register(r, route.Route[route.Empty, route.Empty]{
		Method: u.method, Path: u.path, OperationID: u.operationID, Tags: []string{"Secrets"},
		RateLimit: u.limit, Auth: u.auth,
		Handler: func(context.Context, *route.Empty) (*route.Empty, error) {
			return nil, errutil.NotImplemented("%s %s is not available on this server yet", u.method, u.path)
		},
	})
}

func (h *Handler) registerUnportedV4(r *route.Router) {
	for _, u := range []unported{
		{http.MethodGet, "/id/{secretId}", "getSecretByIdV4", route.SecretsLimit, noTokenModes},
		{http.MethodPost, "/move", "moveSecretsV4", route.SecretsLimit, noTokenModes},
		{http.MethodPost, "/duplicate", "duplicateSecretV4", route.SecretsLimit, noTokenModes},
		{http.MethodPost, "/batch", "createManySecretsV4", route.SecretsLimit, allModes},
		{http.MethodPatch, "/batch", "updateManySecretsV4", route.SecretsLimit, allModes},
		{http.MethodDelete, "/batch", "deleteManySecretsV4", route.SecretsLimit, allModes},
		{http.MethodPost, "/backfill-secret-references", "backfillSecretReferencesV4", route.SecretsLimit, route.Auth(auth.AuthModeJWT)},
		{http.MethodPost, "/{secretName}", "createSecretV4", route.SecretsLimit, allModes},
		{http.MethodPatch, "/{secretName}", "updateSecretV4", route.SecretsLimit, allModes},
		{http.MethodDelete, "/{secretName}", "deleteSecretV4", route.SecretsLimit, legacyModes},
		{http.MethodGet, "/{secretName}/reference-dependency-tree", "getSecretReferencesV4", route.SecretsLimit, userOnlyModes},
		{http.MethodGet, "/{secretName}/secret-reference-tree", "getSecretReferenceTreeV4", route.SecretsLimit, userOnlyModes},
	} {
		u.register(r)
	}
}

func (h *Handler) registerUnportedV3(r *route.Router) {
	for _, u := range []unported{
		{http.MethodPost, "/tags/{secretName}", "", route.WriteLimit, noTokenModes},
		{http.MethodDelete, "/tags/{secretName}", "", route.WriteLimit, route.Auth(auth.AuthModeIdentityAccessToken)},
		{http.MethodGet, "/raw/id/{secretId}", "", route.SecretsLimit, noTokenModes},
		{http.MethodPost, "/raw/{secretName}", "", route.SecretsLimit, legacyModes},
		{http.MethodPatch, "/raw/{secretName}", "", route.SecretsLimit, legacyModes},
		{http.MethodDelete, "/raw/{secretName}", "", route.SecretsLimit, legacyModes},
		{http.MethodGet, "/", "", route.SecretsLimit, legacyModes},
		{http.MethodPost, "/move", "", route.SecretsLimit, noTokenModes},
		{http.MethodPost, "/batch", "", route.SecretsLimit, legacyModes},
		{http.MethodPatch, "/batch", "", route.SecretsLimit, legacyModes},
		{http.MethodDelete, "/batch", "", route.SecretsLimit, legacyModes},
		{http.MethodPost, "/batch/raw", "", route.SecretsLimit, legacyModes},
		{http.MethodPatch, "/batch/raw", "", route.SecretsLimit, legacyModes},
		{http.MethodDelete, "/batch/raw", "", route.SecretsLimit, legacyModes},
		{http.MethodGet, "/{secretName}", "", route.SecretsLimit, legacyModes},
		{http.MethodPost, "/{secretName}", "", route.SecretsLimit, legacyModes},
		{http.MethodPatch, "/{secretName}", "", route.SecretsLimit, legacyModes},
		{http.MethodDelete, "/{secretName}", "", route.SecretsLimit, legacyModes},
	} {
		u.register(r)
	}
}
