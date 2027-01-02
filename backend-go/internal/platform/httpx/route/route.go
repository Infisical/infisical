// Package route is the typed-route helper layer on top of chi.
//
// A route is declared as a value, the way a Fastify route object is declared
// in the TypeScript backend, and registered with Register:
//
//	route.Register(r, route.Route[ListTagsReq, ListTagsRes]{
//		Method:      http.MethodGet,
//		Path:        "/{projectId}/tags",
//		OperationID: "listSecretTags",
//		Tags:        []string{"Folders"},
//		RateLimit:   route.ReadLimit,
//		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
//		Handler:     h.listTags,
//	})
//
// The request type describes where every input comes from via struct tags
// (`path`, `query`, `header`, and a `Body` field for the JSON body); the
// response type is JSON-encoded. The same declaration feeds the OpenAPI
// document. See backend-go/AGENTS.md for the full conventions.
package route

import (
	"context"
	"encoding/json"
	"net/http"
	"reflect"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/infisical/api/internal/platform/auth"
)

// RateLimit names a rate-limit bucket. Values mirror backend/src/server/config/rateLimiter.ts.
type RateLimit string

const (
	NoLimit               RateLimit = ""
	ReadLimit             RateLimit = "read"
	WriteLimit            RateLimit = "write"
	SecretsLimit          RateLimit = "secrets"
	AuthLimit             RateLimit = "auth"
	PublicEndpointLimit   RateLimit = "publicEndpoint"
	InviteUserLimit       RateLimit = "inviteUser"
	MfaLimit              RateLimit = "mfa"
	IdentityCreationLimit RateLimit = "identityCreation"
	ProjectCreationLimit  RateLimit = "projectCreation"
)

// AuthSpec is the route's authentication requirement. The zero value means a public route.
type AuthSpec struct {
	Modes []auth.AuthMode
	// AllowNoOrg mirrors verifyAuth(..., { requireOrg: false }).
	AllowNoOrg bool
	// SkipOrgSsoCheck mirrors route config skipCurrentOrgSsoCheck.
	SkipOrgSsoCheck bool
	// SkipOrgBlocklistCheck mirrors route config skipOrgBlocklistCheck.
	SkipOrgBlocklistCheck bool
}

// Auth requires one of the given auth modes (verifyAuth([...]) in the TS backend).
func Auth(modes ...auth.AuthMode) AuthSpec { return AuthSpec{Modes: modes} }

// AuthNoOrg is Auth for routes that do not need an organization on the token.
func AuthNoOrg(modes ...auth.AuthMode) AuthSpec { return AuthSpec{Modes: modes, AllowNoOrg: true} }

// Route declares one endpoint. Req and Res are plain structs; see Bind for the request tags.
type Route[Req, Res any] struct {
	Method string
	Path   string // chi pattern relative to the router's prefix, e.g. "/{projectId}/tags"

	OperationID string
	Summary     string
	Description string
	Tags        []string
	// Hidden keeps the route out of the published OpenAPI document. A Fastify
	// route is hidden unless its schema says `hide: false`, so set this on every
	// route whose TS schema does not.
	Hidden     bool
	Deprecated bool

	Auth      AuthSpec
	RateLimit RateLimit
	// Status is the success status code; defaults to 200.
	Status int
	// MaxBodyBytes overrides Hooks.MaxBodyBytes for this route (Fastify's per-route bodyLimit); 0 keeps it.
	MaxBodyBytes int64
	// Middleware runs after auth and rate limiting, before binding.
	Middleware []func(http.Handler) http.Handler

	// Validate runs after binding and tag validation, for rules tags cannot express.
	Validate func(ctx context.Context, req *Req) error
	Handler  func(ctx context.Context, req *Req) (*Res, error)
}

// Hooks are the cross-cutting pieces the composition root plugs into a Router.
type Hooks struct {
	// Auth returns the middleware enforcing spec. Required if any route is not public.
	Auth func(spec AuthSpec) func(http.Handler) http.Handler
	// RateLimit returns the middleware for a bucket; nil disables rate limiting.
	// A bucket runs after authentication, because its limit and key may depend on
	// the actor. Routes without a bucket get the NoLimit middleware (the global
	// per-IP limit) before authentication.
	RateLimit func(limit RateLimit) func(http.Handler) http.Handler
	// WriteError renders err in the Infisical error format.
	WriteError func(w http.ResponseWriter, r *http.Request, err error)
	// MaxBodyBytes caps JSON bodies; 0 means DefaultMaxBodyBytes.
	MaxBodyBytes int64
}

// DefaultMaxBodyBytes matches Fastify's default bodyLimit.
const DefaultMaxBodyBytes = 1 << 20

// Router is a chi.Router plus the hooks and the OpenAPI collector.
type Router struct {
	mux    chi.Router
	prefix string
	hooks  *Hooks
	spec   *Spec
	// mounted holds the sub-router of every prefix mounted so far, shared by the whole tree.
	mounted map[string]chi.Router
}

func NewRouter(mux chi.Router, hooks *Hooks, spec *Spec) *Router {
	if spec == nil {
		spec = NewSpec()
	}
	return &Router{mux: mux, hooks: hooks, spec: spec, mounted: map[string]chi.Router{}}
}

// Route mounts fn under prefix, like server.register(fn, { prefix }) in Fastify. Several domains
// may share a prefix (each wire file mounts its own routes under /api/v1/organizations): chi
// refuses to mount a path twice, so later calls register on the sub-router the first one created.
func (r *Router) Route(prefix string, fn func(r *Router)) {
	full := r.prefix + prefix
	sub, ok := r.mounted[full]
	if !ok {
		sub = chi.NewRouter()
		r.mounted[full] = sub
		r.mux.Mount(prefix, sub)
	}
	fn(&Router{mux: sub, prefix: full, hooks: r.hooks, spec: r.spec, mounted: r.mounted})
}

// Use adds plain middleware to every route registered on this router afterwards.
func (r *Router) Use(mw ...func(http.Handler) http.Handler) { r.mux.Use(mw...) }

// Mux exposes the underlying chi router for the rare untyped handler (WebSockets, streaming).
func (r *Router) Mux() chi.Router { return r.mux }

// Spec returns the OpenAPI collector shared by the whole router tree.
func (r *Router) Spec() *Spec { return r.spec }

// Register adds a typed route. It panics on a malformed declaration so mistakes fail at boot.
func Register[Req, Res any](r *Router, rt Route[Req, Res]) {
	if rt.Method == "" || rt.Path == "" || rt.Handler == nil {
		panic("route: Method, Path and Handler are required (" + rt.Method + " " + r.prefix + rt.Path + ")")
	}
	plan := mustPlan(reflect.TypeFor[Req](), rt.Method+" "+r.prefix+rt.Path)
	status := rt.Status
	if status == 0 {
		status = http.StatusOK
	}
	maxBody := r.hooks.MaxBodyBytes
	if maxBody == 0 {
		maxBody = DefaultMaxBodyBytes
	}
	if rt.MaxBodyBytes > 0 {
		maxBody = rt.MaxBodyBytes
	}
	writeErr := r.hooks.WriteError

	var h http.Handler = http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		ctx := context.WithValue(req.Context(), httpKey{}, &httpState{w: w, r: req})
		var in Req
		if err := plan.bind(req, w, maxBody, reflect.ValueOf(&in).Elem()); err != nil {
			writeErr(w, req, err)
			return
		}
		if err := validateStruct(&in); err != nil {
			writeErr(w, req, err)
			return
		}
		if rt.Validate != nil {
			if err := rt.Validate(ctx, &in); err != nil {
				writeErr(w, req, err)
				return
			}
		}
		out, err := rt.Handler(ctx, &in)
		if err != nil {
			writeErr(w, req, err)
			return
		}
		writeResponse(w, req, status, out, writeErr)
	})

	mws := make([]func(http.Handler) http.Handler, 0, len(rt.Middleware)+2)
	limited := r.hooks.RateLimit != nil
	if limited && rt.RateLimit == NoLimit {
		mws = append(mws, r.hooks.RateLimit(NoLimit))
	}
	if len(rt.Auth.Modes) > 0 {
		if r.hooks.Auth == nil {
			panic("route: Hooks.Auth is required for authenticated route " + rt.Method + " " + r.prefix + rt.Path)
		}
		mws = append(mws, r.hooks.Auth(rt.Auth))
	}
	if limited && rt.RateLimit != NoLimit {
		mws = append(mws, r.hooks.RateLimit(rt.RateLimit))
	}
	mws = append(mws, rt.Middleware...)
	for i := len(mws) - 1; i >= 0; i-- {
		h = mws[i](h)
	}
	r.mux.Method(rt.Method, rt.Path, h)

	r.spec.add(&operation{
		method: rt.Method, path: r.prefix + rt.Path, id: rt.OperationID, summary: rt.Summary,
		description: rt.Description, tags: rt.Tags, hidden: rt.Hidden, deprecated: rt.Deprecated,
		auth: rt.Auth, status: status, req: reflect.TypeFor[Req](), res: reflect.TypeFor[Res](),
	})
}

// Empty is the request or response type of a route with no input or no body.
type Empty struct{}

// Responder lets a response type write itself (redirects, files, non-JSON bodies, cookies).
type Responder interface {
	Respond(w http.ResponseWriter, r *http.Request) error
}

func writeResponse(w http.ResponseWriter, r *http.Request, status int, out any, writeErr func(http.ResponseWriter, *http.Request, error)) {
	if rs, ok := out.(Responder); ok {
		if err := rs.Respond(w, r); err != nil {
			writeErr(w, r, err)
		}
		return
	}
	if status == http.StatusNoContent {
		w.WriteHeader(status)
		return
	}
	buf, err := json.Marshal(out)
	if err != nil {
		writeErr(w, r, err)
		return
	}
	ct := "application/json; charset=utf-8"
	if strings.HasPrefix(r.Header.Get("Content-Type"), "application/scim+json") || strings.Contains(r.Header.Get("Accept"), "application/scim+json") {
		ct = "application/scim+json; charset=utf-8"
	}
	w.Header().Set("Content-Type", ct)
	w.WriteHeader(status)
	_, _ = w.Write(buf)
}

type httpKey struct{}

type httpState struct {
	w http.ResponseWriter
	r *http.Request
}

// Request returns the raw request for handlers that need cookies or other transport details.
func Request(ctx context.Context) *http.Request {
	if s, ok := ctx.Value(httpKey{}).(*httpState); ok {
		return s.r
	}
	return nil
}

// ResponseWriter returns the raw writer, for setting headers or cookies before returning.
func ResponseWriter(ctx context.Context) http.ResponseWriter {
	if s, ok := ctx.Value(httpKey{}).(*httpState); ok {
		return s.w
	}
	return nil
}
