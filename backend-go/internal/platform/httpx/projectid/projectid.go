// Package projectid resolves the project a request acts on for the products
// whose API routes are addressed by organization rather than by project: PAM,
// Certificate Manager and Secret Scanning. It ports the inject-*-project-id
// plugins of backend/src/server/plugins.
//
// Each middleware goes in Route.Middleware of the product's routes (the TS
// plugins select them by URL prefix), so it runs after authentication and
// before binding. Handlers read the result with the matching accessor. A
// request without an organization passes through with no project.
package projectid

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"regexp"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type product int

const (
	pam product = iota
	certManager
	secretScanning
)

type contextKey struct{ product product }

func with(r *http.Request, p product, projectID string) *http.Request {
	return r.WithContext(context.WithValue(r.Context(), contextKey{p}, projectID))
}

func from(ctx context.Context, p product) string {
	if projectID, ok := ctx.Value(contextKey{p}).(string); ok {
		return projectID
	}
	return ""
}

// PAM returns the PAM project of the request's organization, "" when the request has no organization.
func PAM(ctx context.Context) string { return from(ctx, pam) }

// CertManager returns the Certificate Manager project the request acts on.
func CertManager(ctx context.Context) string { return from(ctx, certManager) }

// SecretScanning returns the Secret Scanning project the request acts on.
func SecretScanning(ctx context.Context) string { return from(ctx, secretScanning) }

// WriteError renders an error in the Infisical error format.
type WriteError func(http.ResponseWriter, *http.Request, error)

// actorOrgID returns the organization of the authenticated actor, "" when there is none.
func actorOrgID(ctx context.Context) string {
	identity, err := auth.IdentityFromContext(ctx)
	if err != nil || identity.OrgID == uuid.Nil {
		return ""
	}
	return identity.OrgID.String()
}

var uuidPattern = regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

// activeProjectCookie returns the project the user last opened in the UI, "" when the cookie is absent or malformed.
func activeProjectCookie(r *http.Request, prefix, orgID string) string {
	cookie, err := r.Cookie(prefix + orgID)
	if err != nil || !uuidPattern.MatchString(cookie.Value) {
		return ""
	}
	return cookie.Value
}

// bodyProjectID returns the string "projectId" of a JSON object body, leaving
// the body readable again. Anything else is "": binding reports a malformed body later.
func bodyProjectID(r *http.Request) string {
	if r.Body == nil || r.Body == http.NoBody {
		return ""
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, route.DefaultMaxBodyBytes+1))
	r.Body = struct {
		io.Reader
		io.Closer
	}{io.MultiReader(bytes.NewReader(raw), r.Body), r.Body}
	if err != nil {
		return ""
	}
	var body struct {
		ProjectID any `json:"projectId"`
	}
	if json.Unmarshal(raw, &body) != nil {
		return ""
	}
	if projectID, ok := body.ProjectID.(string); ok {
		return projectID
	}
	return ""
}

// PAMResolver finds the PAM project of an organization, creating it on first use.
type PAMResolver interface {
	Resolve(ctx context.Context, orgID string) (projectID string, err error)
}

// InjectPAM resolves the organization's PAM project.
func InjectPAM(resolver PAMResolver, writeError WriteError) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			orgID := actorOrgID(r.Context())
			if orgID == "" {
				next.ServeHTTP(w, r)
				return
			}
			projectID, err := resolver.Resolve(r.Context(), orgID)
			if err != nil {
				writeError(w, r, err)
				return
			}
			next.ServeHTTP(w, with(r, pam, projectID))
		})
	}
}

// CertManagerResolver knows the Certificate Manager projects of an organization.
type CertManagerResolver interface {
	IsCertManagerProject(ctx context.Context, projectID, orgID string) (bool, error)
	// Resolve returns the organization's default project, creating it on first use.
	Resolve(ctx context.Context, orgID string) (projectID string, err error)
}

const certManagerCookiePrefix = "infisical-cm-active-project-"

// InjectCertManager picks the Certificate Manager project: one the request names
// (query, then body, then the projectId or workspaceId path parameter) must
// belong to the organization; else the UI's active-project cookie when still
// valid; else the organization's default project.
//
// Do not add it to /api/v1/cert-manager/instance routes or /api/v1/cert-manager/export, which act on no project.
func InjectCertManager(resolver CertManagerResolver, writeError WriteError) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			ctx := r.Context()
			orgID := actorOrgID(ctx)
			if orgID == "" {
				next.ServeHTTP(w, r)
				return
			}

			explicit := r.URL.Query().Get("projectId")
			if explicit == "" {
				explicit = bodyProjectID(r)
			}
			if explicit == "" {
				if explicit = chi.URLParam(r, "projectId"); explicit == "" {
					explicit = chi.URLParam(r, "workspaceId")
				}
			}
			if explicit != "" {
				valid := uuidPattern.MatchString(explicit)
				if valid {
					var err error
					if valid, err = resolver.IsCertManagerProject(ctx, explicit, orgID); err != nil {
						writeError(w, r, err)
						return
					}
				}
				if !valid {
					writeError(w, r, errutil.BadRequest("Invalid Certificate Manager project."))
					return
				}
				next.ServeHTTP(w, with(r, certManager, explicit))
				return
			}

			if fromCookie := activeProjectCookie(r, certManagerCookiePrefix, orgID); fromCookie != "" {
				valid, err := resolver.IsCertManagerProject(ctx, fromCookie, orgID)
				if err != nil {
					writeError(w, r, err)
					return
				}
				if valid {
					next.ServeHTTP(w, with(r, certManager, fromCookie))
					return
				}
			}

			projectID, err := resolver.Resolve(ctx, orgID)
			if err != nil {
				writeError(w, r, err)
				return
			}
			next.ServeHTTP(w, with(r, certManager, projectID))
		})
	}
}

// SecretScanningResolver knows the Secret Scanning projects of an organization.
type SecretScanningResolver interface {
	IsSecretScanningProject(ctx context.Context, projectID, orgID string) (bool, error)
	// FindActiveProjectID returns "" when the organization has no project. It never
	// creates one: these routes accept tokens whose scopes are only checked later, against the project.
	FindActiveProjectID(ctx context.Context, orgID string) (projectID string, err error)
}

// Location is where a Secret Scanning route declares its projectId input.
type Location int

const (
	InQuery Location = iota
	InBody
)

const secretScanningCookiePrefix = "infisical-ss-active-project-"

// InjectSecretScanning picks the Secret Scanning project for a route that
// declares a projectId input; routes keyed by a data source or finding do not
// use it. The id is read only from the declared location, so an undeclared query
// parameter cannot redirect a body-addressed create. A named project must belong
// to the organization (404); a stale cookie is ignored, since the user never typed it.
func InjectSecretScanning(resolver SecretScanningResolver, declared Location, writeError WriteError) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			ctx := r.Context()
			orgID := actorOrgID(ctx)
			if orgID == "" {
				next.ServeHTTP(w, r)
				return
			}

			var explicit string
			switch declared {
			case InQuery:
				explicit = r.URL.Query().Get("projectId")
			case InBody:
				explicit = bodyProjectID(r)
			}
			if explicit = strings.TrimSpace(explicit); explicit != "" {
				valid, err := resolver.IsSecretScanningProject(ctx, explicit, orgID)
				if err != nil {
					writeError(w, r, err)
					return
				}
				if !valid {
					writeError(w, r, errutil.NotFound("Secret Scanning project with ID '%s' not found in this organization", explicit))
					return
				}
				next.ServeHTTP(w, with(r, secretScanning, explicit))
				return
			}

			if fromCookie := activeProjectCookie(r, secretScanningCookiePrefix, orgID); fromCookie != "" {
				valid, err := resolver.IsSecretScanningProject(ctx, fromCookie, orgID)
				if err != nil {
					writeError(w, r, err)
					return
				}
				if valid {
					next.ServeHTTP(w, with(r, secretScanning, fromCookie))
					return
				}
			}

			projectID, err := resolver.FindActiveProjectID(ctx, orgID)
			if err != nil {
				writeError(w, r, err)
				return
			}
			if projectID == "" {
				writeError(w, r, errutil.BadRequest("This organization has no Secret Scanning project yet. Open Secret Scanning in Infisical to set it up, or pass a projectId."))
				return
			}
			next.ServeHTTP(w, with(r, secretScanning, projectID))
		})
	}
}
