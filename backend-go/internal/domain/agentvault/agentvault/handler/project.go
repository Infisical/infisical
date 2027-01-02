// Package handler holds what every Agent Vault router shares: reading the project a request names.
// Spec: backend/src/ee/routes/v1/agent-vault-routers/agent-vault-router-fns.ts.
package handler

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// ProjectResolver checks a projectId against the actor's org, or falls back to the org's original project.
type ProjectResolver interface {
	ResolveProject(ctx context.Context, actor *auth.Identity, projectID, route string) (string, error)
}

// ProjectIDFrom is where a route reads projectId.
type ProjectIDFrom int

const (
	FromQuery ProjectIDFrom = iota
	FromBody
)

const maxPeekedBody = 1 << 20

// RequestedProjectID is resolveRequestedProjectId: a projectId sent where the route does not read it would otherwise
// be ignored and the request would act on the fallback project, so it is a 400. The check goes with the fallback.
func RequestedProjectID(ctx context.Context, resolver ProjectResolver, actor *auth.Identity, projectID *string, from ProjectIDFrom) (string, error) {
	r := route.Request(ctx)
	if r != nil {
		switch from {
		case FromQuery:
			if bodyHasProjectID(r) {
				return "", errutil.BadRequest("This route reads projectId from the query string")
			}
		case FromBody:
			if r.URL.Query().Has("projectId") {
				return "", errutil.BadRequest("This route reads projectId from the request body")
			}
		}
	}
	requested := ""
	if projectID != nil {
		requested = *projectID
	}
	return resolver.ResolveProject(ctx, actor, requested, routeName(r))
}

// bodyHasProjectID reads the body of a query-reading route, which the route binder leaves unread.
func bodyHasProjectID(r *http.Request) bool {
	if r.Body == nil {
		return false
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxPeekedBody))
	if err != nil || len(raw) == 0 {
		return false
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal(raw, &fields) != nil {
		return false
	}
	_, ok := fields["projectId"]
	return ok
}

func routeName(r *http.Request) string {
	if r == nil {
		return ""
	}
	pattern := r.URL.Path
	if rc := chi.RouteContext(r.Context()); rc != nil && rc.RoutePattern() != "" {
		pattern = rc.RoutePattern()
	}
	return r.Method + " " + strings.TrimSuffix(pattern, "/*")
}

// CheckProjectID is AgentVaultProjectIdSchema: trimmed, lower-cased, 1 to 36 characters.
func CheckProjectID(projectID *string, path ...any) []errutil.Issue {
	if projectID == nil {
		return nil
	}
	*projectID = strings.ToLower(strings.TrimSpace(*projectID))
	switch {
	case *projectID == "":
		return []errutil.Issue{errutil.TooSmall(errutil.SizeString, 1, "", path...)}
	case len(*projectID) > 36:
		return []errutil.Issue{errutil.TooBig(errutil.SizeString, 36, "", path...)}
	}
	return nil
}
