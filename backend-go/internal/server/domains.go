package server

import (
	"context"
	"log/slog"
	"net/http"

	"github.com/go-chi/chi/v5"

	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth/apiauth"
	"github.com/infisical/api/internal/platform/httpx"
	middlewares "github.com/infisical/api/internal/platform/httpx/middleware"
	"github.com/infisical/api/internal/platform/httpx/ratelimit"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/httpx/swaggerui"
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
	// Start runs after every Build and Mount: background work (workers, crons,
	// timers) that needs the other domains wired first begins here.
	Start func(ctx context.Context, w *Wiring) error
	// Stop runs on shutdown, after the HTTP server stopped accepting requests.
	Stop func(ctx context.Context)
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

// stopDomains runs every domain's Stop, in reverse registration order.
func stopDomains(ctx context.Context) {
	for i := len(domains) - 1; i >= 0; i-- {
		if domains[i].Stop != nil {
			domains[i].Stop(ctx)
		}
	}
}

func registerDomainRoutes(ctx context.Context, mux chi.Router, logger *slog.Logger, infra *api.Infra, svc *api.Services) (*Wiring, error) {
	spec := route.NewSpec()
	spec.Full = isOpenAPIFullSpec(infra.Config.NodeEnv)
	spec.DocumentHiddenRoutes = infra.Config.IsDevelopmentMode
	limiter := newRateLimiter(logger, infra)
	mux.NotFound(limiter.Global(http.HandlerFunc(middlewares.NotFound)).ServeHTTP)
	w := &Wiring{
		Logger: logger, Infra: infra, Services: svc,
		Router: route.NewRouter(mux, newRouteHooks(logger, svc.Platform, limiter), spec),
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
	// runModeRoutes keeps a worker-only process to the status probe.
	for _, d := range domains {
		if d.Mount != nil {
			d.Mount(w)
		}
	}
	for _, d := range domains {
		if d.Start == nil {
			continue
		}
		if err := d.Start(ctx, w); err != nil {
			return nil, err
		}
	}
	spec.Mount(mux, httpx.NewErrorWriter(logger).Write)
	if err := swaggerui.Mount(mux, "/api/docs"); err != nil {
		return nil, err
	}
	return w, nil
}

func newRouteHooks(logger *slog.Logger, platform *api.PlatformServices, limiter *ratelimit.Limiter) *route.Hooks {
	writeError := httpx.NewErrorWriter(logger).Write
	if platform.AuditLog != nil {
		writeError = auditlog.WithPermissionDeniedAudit(platform.AuditLog, writeError)
	}
	return &route.Hooks{
		Auth: func(spec route.AuthSpec) func(http.Handler) http.Handler {
			return platform.ApiAuthenticator.RouteAuthWithChecks(spec.Modes, spec.AllowNoOrg, apiauth.ActorChecks{
				SkipOrgSsoCheck: spec.SkipOrgSsoCheck, SkipOrgBlocklistCheck: spec.SkipOrgBlocklistCheck,
			})
		},
		RateLimit:  rateLimitHook(limiter),
		WriteError: writeError,
	}
}
