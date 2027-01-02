package server

import (
	"context"
	"log/slog"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/infisical/api/internal/ee/services/ratelimit"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/auth/apiauth"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/server/api"
)

// Wiring is what a domain's wire_<domain>.go file receives to build and mount itself.
type Wiring struct {
	Logger   *slog.Logger
	Infra    *api.Infra
	Services *api.Services
	// Router is the typed router at the server root; mount with Router.Route("/api/v1/...", h.Register).
	Router *route.Router
	shared map[string]any
}

// Domain is one domain's composition: Build constructs its stores and services
// (and may Provide them to other domains), Mount registers its routes. Every
// Build runs before any Mount, so Mount and request-time code may Resolve
// services another domain provided.
type Domain struct {
	Name  string
	Build func(ctx context.Context, w *Wiring) error
	Mount func(w *Wiring)
}

var domains []Domain

// RegisterDomain is called from init() in each wire_<domain>.go file, so adding
// a domain never edits a shared file.
func RegisterDomain(d Domain) { domains = append(domains, d) }

// Provide publishes a service under a name (use the domain package path, e.g. "platform/projects").
func Provide(w *Wiring, name string, svc any) {
	if _, dup := w.shared[name]; dup {
		panic("server: service provided twice: " + name)
	}
	w.shared[name] = svc
}

// Resolve returns the service another domain provided. Call it from Mount or
// later (never from Build, whose order is undefined); it panics at boot when the
// service is missing or has the wrong type.
func Resolve[T any](w *Wiring, name string) T {
	svc, ok := w.shared[name].(T)
	if !ok {
		panic("server: no service " + name + " of the requested type")
	}
	return svc
}

func registerDomainRoutes(ctx context.Context, mux chi.Router, logger *slog.Logger, infra *api.Infra, svc *api.Services) (*route.Spec, error) {
	spec := route.NewSpec()
	w := &Wiring{
		Logger: logger, Infra: infra, Services: svc,
		Router: route.NewRouter(mux, newRouteHooks(logger, svc.Platform), spec),
		shared: map[string]any{},
	}
	for _, d := range domains {
		if d.Build == nil {
			continue
		}
		if err := d.Build(ctx, w); err != nil {
			return nil, err
		}
	}
	for _, d := range domains {
		if d.Mount != nil {
			d.Mount(w)
		}
	}
	mux.Get("/api/docs/json", spec.Handler())
	return spec, nil
}

var (
	authModes = map[auth.AuthMode]apiauth.AuthMode{
		auth.AuthModeJWT:                 apiauth.JWTAuth,
		auth.AuthModeIdentityAccessToken: apiauth.IdentityAccessTokenAuth,
		auth.AuthModeServiceToken:        apiauth.ServiceTokenAuth,
	}
	rateLimitPresets = map[route.RateLimit]ratelimit.Preset{
		route.ReadLimit:             ratelimit.PresetRead,
		route.WriteLimit:            ratelimit.PresetWrite,
		route.SecretsLimit:          ratelimit.PresetSecrets,
		route.AuthLimit:             ratelimit.PresetAuth,
		route.MfaLimit:              ratelimit.PresetMfa,
		route.PublicEndpointLimit:   ratelimit.PresetPublicEndpoint,
		route.InviteUserLimit:       ratelimit.PresetInviteUser,
		route.IdentityCreationLimit: ratelimit.PresetIdentityCreation,
		route.ProjectCreationLimit:  ratelimit.PresetProjectCreation,
		"auditLogCount":             ratelimit.PresetAuditLogCount,
		"auditLogExport":            ratelimit.PresetAuditLogExport,
		"aiPrompt":                  ratelimit.PresetAiPrompt,
	}
)

func newRouteHooks(logger *slog.Logger, platform *api.PlatformServices) *route.Hooks {
	writeError := httpx.NewErrorWriter(logger).Write
	if platform.AuditLog != nil {
		writeError = auditlog.WithPermissionDeniedAudit(platform.AuditLog, writeError)
	}
	return &route.Hooks{
		Auth: func(spec route.AuthSpec) func(http.Handler) http.Handler {
			modes := make([]apiauth.AuthMode, 0, len(spec.Modes))
			for _, mode := range spec.Modes {
				mapped, ok := authModes[mode]
				if !ok {
					panic("server: no authenticator for auth mode " + string(mode))
				}
				modes = append(modes, mapped)
			}
			return platform.ApiAuthenticator.RequireAuth(apiauth.WithAuthModes(modes...))
		},
		RateLimit: func(limit route.RateLimit) func(http.Handler) http.Handler {
			preset, ok := rateLimitPresets[limit]
			if !ok {
				panic("server: no rate limit preset for " + string(limit))
			}
			return platform.RateLimit.Middleware(preset)
		},
		WriteError: writeError,
	}
}
