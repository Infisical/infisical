// Package handler declares the point-in-time recovery and secret version routes. Folder commit
// history, rollback, revert and version redaction are not ported yet, so every route answers 501
// with the TS method, path, auth modes, rate limit and operationId in place.
// Spec: backend/src/ee/routes/v1/pit-router.ts, v1/secret-version-router.ts, v2/secret-version-router.ts.
package handler

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

var (
	userAuth                  = route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth)
	errPITNotImplemented      = errutil.NotImplemented("Point-in-time recovery is not implemented yet")
	errVersionsNotImplemented = errutil.NotImplemented("Secret versions are not implemented yet")
)

type pending struct {
	method, path, operationID string
	limit                     route.RateLimit
}

func register(r *route.Router, tags []string, err *errutil.Error, routes []pending) {
	for _, p := range routes {
		route.Register(r, route.Route[route.Empty, route.Empty]{
			Method: p.method, Path: p.path, OperationID: p.operationID, Tags: tags, RateLimit: p.limit, Auth: userAuth,
			Handler: func(context.Context, *route.Empty) (*route.Empty, error) { return nil, err },
		})
	}
}

// RegisterPIT mounts the routes; the caller supplies the /api/v1/pit prefix.
func RegisterPIT(r *route.Router) {
	register(r, []string{"PIT"}, errPITNotImplemented, []pending{
		{http.MethodGet, "/commits/count", "getFolderCommitsCount", route.ReadLimit},
		{http.MethodGet, "/commits", "listFolderCommits", route.ReadLimit},
		{http.MethodGet, "/commits/authors", "listFolderCommitAuthors", route.ReadLimit},
		{http.MethodGet, "/commits/{commitId}/changes", "getFolderCommitChanges", route.ReadLimit},
		{http.MethodGet, "/commits/{commitId}/compare", "compareFolderCommit", route.ReadLimit},
		{http.MethodPost, "/commits/{commitId}/rollback", "rollbackFolderCommit", route.ReadLimit},
		{http.MethodPost, "/commits/{commitId}/revert", "revertFolderCommit", route.ReadLimit},
		{http.MethodGet, "/commits/{commitId}", "getFolderStateAtCommit", route.ReadLimit},
		{http.MethodPost, "/batch/commit", "createBatchFolderCommit", route.SecretsLimit},
	})
}

// RegisterSecretVersionsV1 mounts the route; the caller supplies the
// /api/v1/secret/{secretId}/secret-versions prefix.
func RegisterSecretVersionsV1(r *route.Router) {
	register(r, []string{"Secret Versions"}, errVersionsNotImplemented, []pending{
		{http.MethodGet, "/", "listSecretVersionsById", route.ReadLimit},
	})
}

// RegisterSecretVersionsV2 mounts the route; the caller supplies the /api/v2/secret-versions prefix.
func RegisterSecretVersionsV2(r *route.Router) {
	register(r, []string{"Secret Versions"}, errVersionsNotImplemented, []pending{
		{http.MethodDelete, "/{versionId}/redact-value", "redactSecretVersionValue", route.WriteLimit},
	})
}
