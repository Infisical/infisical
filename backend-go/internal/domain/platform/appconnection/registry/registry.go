// Package registry is how the app connection framework reaches provider code. Each provider is one
// package under appconnection/providers/<name> that calls Register from init(); the composition
// root blank-imports the provider packages. The services never import a provider.
//
// Spec: backend/src/domains/platform/app-connections/ce/clients/connection-provider-registry.ts,
// models/connection-method.ts (PROVIDER_TRAITS) and the per-provider router/schemas files.
package registry

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"slices"
	"sort"
	"strings"
	"sync"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnection/credschema"
	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/egress"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// Method is one auth method of a provider.
type Method struct {
	// Method is the stored value ("api-key"); Name the display name ("API Key").
	Method string
	Name   string
	// Credentials is the shape a create request's credentials must have for this method.
	Credentials credschema.Object
	// Sanitized lists the credential keys the API returns; everything else stays secret.
	Sanitized []string

	AuthenticatesAsGateway    bool
	HandsCredentialsToGateway bool
	UsesGitHubApp             bool
	RotationStrategy          models.RotationStrategy
}

// Definition is everything the framework needs to know about one provider.
type Definition struct {
	App      models.Provider
	deferred bool
	// OptionName is the name the options list shows when it differs from the provider's display name.
	OptionName string
	Methods    []Method

	// RequiresGateway: the service can only be reached through a gateway.
	RequiresGateway bool
	// AccountMismatch returns why updated credentials cannot replace existing ones, for providers
	// whose connections are tied to the external account they were created for.
	AccountMismatch func(existing, updated models.Credentials) string

	// What the provider's create and update requests accept beyond name, description and credentials.
	SupportsPlatformManagedCredentials bool
	SupportsGateways                   bool
	SupportsCredentialRotation         bool
	// RotatingMethod, when set, is the only method a create request may enable rotation with
	// (refineCredentialRotationMethod in the TS schemas).
	RotatingMethod string

	// UpdateCredentials are the shapes an update request's credentials are tried against, in order;
	// the first that accepts them wins, as the Zod union in the TS update schema does. Empty means
	// the methods' own shapes in their declared order.
	UpdateCredentials []credschema.Object

	// OptionExtras adds provider-specific keys to the options entry (an OAuth client ID, an app slug).
	OptionExtras func(env Env) map[string]any

	// Validate checks the credentials against the provider and returns what to store, which may
	// differ from what was sent (an exchanged OAuth code, a resolved account ID).
	Validate func(ctx context.Context, deps *Deps, in *ValidateInput) (models.Credentials, error)
	// TransitionToPlatform swaps the credentials for ones only Infisical knows and calls save with
	// them. Nil for providers that do not support platform managed credentials.
	TransitionToPlatform func(ctx context.Context, deps *Deps, in *ValidateInput, save func(ctx context.Context, credentials models.Credentials) error) error
	// Federated returns what an admin registers with the provider so it trusts tokens Infisical
	// signs for the connection. Nil for providers and methods without federation.
	Federated func(deps *Deps, connection *models.Revealed) map[string]any

	// Routes registers the provider's lookup routes (list projects, list models, ...) next to its
	// CRUD routes. Nil when it has none.
	Routes func(r *route.Router, deps *RouteDeps)
}

// ValidateInput is a connection's configuration being validated.
type ValidateInput struct {
	App         models.Provider
	Method      string
	Credentials models.Credentials
	OrgID       uuid.UUID
	ProjectID   string
	ProjectType models.ProjectType
	Version     int
	// ConnectionID and ConnectionName are set when an existing connection is being updated.
	ConnectionID   uuid.UUID
	ConnectionName string
	// GatewayID is the gateway to validate through; nil for a direct connection.
	GatewayID *uuid.UUID
}

// Env is the instance's overridable environment (INF_APP_CONNECTION_* and friends), by variable name.
type Env map[string]string

// Deps is what provider code may use. The composition root fills it once.
type Deps struct {
	// Egress is the policy every call to a user-configured host goes through.
	Egress     egress.Policy
	HTTPClient *http.Client
	// Env reads the instance's overridable environment.
	Env func(ctx context.Context) (Env, error)
	// SiteURL is this instance's public URL.
	SiteURL                          string
	Cloud                            bool
	LocalUniversalAuthClientIDExists func(ctx context.Context, clientID string) (bool, error)
	SignOIDCToken                    func(ctx context.Context, connectionID, orgID uuid.UUID, projectID, audience string) (string, error)
	ResolveGitHubApp                 func(ctx context.Context, provider models.Provider, appID *uuid.UUID, orgID uuid.UUID, projectID string) (*GitHubAppCredentials, error)
}

// RouteDeps is what a provider's lookup routes may use.
type RouteDeps struct {
	*Deps
	Logger *slog.Logger
	// Connect returns the connection decrypted after checking the actor may connect with it and
	// that it is for one of the providers.
	Connect                  func(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID, providers ...models.Provider) (*models.Revealed, error)
	SaveRefreshedCredentials func(ctx context.Context, connectionID uuid.UUID, credentials models.Credentials, ifCurrentHash string) error
}

var (
	mu          sync.RWMutex
	definitions = map[models.Provider]*Definition{}
)

// Register adds a provider. It panics on a malformed or duplicate definition so mistakes fail at boot.
func Register(d Definition) {
	mu.Lock()
	defer mu.Unlock()
	if !d.App.IsKnown() {
		panic(fmt.Sprintf("appconnection registry: unknown provider %q", d.App))
	}
	if _, dup := definitions[d.App]; dup {
		panic(fmt.Sprintf("appconnection registry: provider %q registered twice", d.App))
	}
	if len(d.Methods) == 0 || d.Validate == nil {
		panic(fmt.Sprintf("appconnection registry: provider %q needs at least one method and Validate", d.App))
	}
	definitions[d.App] = &d
}

// Get returns a provider's definition.
func Get(app models.Provider) (*Definition, bool) {
	mu.RLock()
	defer mu.RUnlock()
	d, ok := definitions[app]
	return d, ok
}

// RegisterDeferred exposes the shared routes without enabling writes to a deferred provider.
func RegisterDeferred(app models.Provider, methods ...Method) {
	mu.Lock()
	defer mu.Unlock()
	if !app.IsKnown() {
		panic(fmt.Sprintf("appconnection registry: unknown provider %q", app))
	}
	d := Definition{App: app, Methods: methods}
	if existing := definitions[app]; existing != nil {
		d = *existing
	}
	d.deferred = true
	d.Routes = nil
	definitions[app] = &d
}

func (d *Definition) WriteError() error {
	if d != nil && d.deferred {
		return errutil.BadRequest("%s is not supported in this version", d.App.Name())
	}
	return nil
}

func WriteError(app models.Provider) error {
	d, _ := Get(app)
	return d.WriteError()
}

// All returns every registered provider, sorted by slug.
func All() []*Definition {
	mu.RLock()
	defer mu.RUnlock()
	all := make([]*Definition, 0, len(definitions))
	for _, d := range definitions {
		all = append(all, d)
	}
	sort.Slice(all, func(i, j int) bool { return all[i].App < all[j].App })
	return all
}

func (d *Definition) method(method string) *Method {
	for i := range d.Methods {
		if d.Methods[i].Method == method {
			return &d.Methods[i]
		}
	}
	return nil
}

// MethodNames lists the provider's methods as stored values, in declared order.
func (d *Definition) MethodNames() []string {
	names := make([]string, len(d.Methods))
	for i := range d.Methods {
		names[i] = d.Methods[i].Method
	}
	return names
}

// MethodOf is what the provider and one of its methods require of a connection. A method this
// release does not know (a row written by a newer one) carries no traits and reads as its stored value.
func MethodOf(app models.Provider, method string) models.Method {
	m := models.Method{Provider: app, Method: method, Name: method}
	d, ok := Get(app)
	if !ok {
		return m
	}
	m.RequiresGateway, m.AccountMismatch = d.RequiresGateway, d.AccountMismatch
	if def := d.method(method); def != nil {
		m.Name = def.Name
		m.AuthenticatesAsGateway, m.HandsCredentialsToGateway = def.AuthenticatesAsGateway, def.HandsCredentialsToGateway
		m.UsesGitHubApp, m.RotationStrategy = def.UsesGitHubApp, def.RotationStrategy
	}
	return m
}

// ParseCredentials checks a create request's method and credentials. path is where the
// credentials sit in the request body.
func (d *Definition) ParseCredentials(method string, raw json.RawMessage, path ...any) (models.Credentials, []errutil.Issue) {
	def := d.method(method)
	if def == nil {
		return nil, []errutil.Issue{{
			Code:    "invalid_union_discriminator",
			Message: "Invalid discriminator value. Expected " + quotedList(d.MethodNames()),
			Path:    []any{"method"},
		}}
	}
	return def.Credentials.Parse(raw, path...)
}

// ParseUpdateCredentials checks an update request's credentials, which name no method.
func (d *Definition) ParseUpdateCredentials(raw json.RawMessage, path ...any) (models.Credentials, []errutil.Issue) {
	shapes := d.UpdateCredentials
	if len(shapes) == 0 {
		for i := range d.Methods {
			shapes = append(shapes, d.Methods[i].Credentials)
		}
	}
	var first []errutil.Issue
	for i := range shapes {
		values, issues := shapes[i].Parse(raw, path...)
		if len(issues) == 0 {
			return values, nil
		}
		if first == nil {
			first = issues
		}
	}
	if len(shapes) == 1 {
		return nil, first
	}
	return nil, []errutil.Issue{{Code: "invalid_union", Message: "Invalid input", Path: path}}
}

// FitsMethod reports whether credentials have the shape the method requires, as the service
// checks before validating an update against the stored method.
func (d *Definition) FitsMethod(method string, credentials models.Credentials) (models.Credentials, bool) {
	def := d.method(method)
	if def == nil {
		return nil, false
	}
	raw, err := json.Marshal(credentials)
	if err != nil {
		return nil, false
	}
	values, issues := def.Credentials.Parse(raw)
	return values, len(issues) == 0
}

// Sanitize keeps only the credential keys the API may return for the method.
func (d *Definition) Sanitize(method string, credentials models.Credentials) map[string]any {
	sanitized := map[string]any{}
	def := d.method(method)
	if def == nil {
		return sanitized
	}
	for _, key := range def.Sanitized {
		if value, ok := credentials[key]; ok {
			sanitized[key] = value
		}
	}
	return sanitized
}

// Option is the provider's entry in the options list.
func (d *Definition) Option(env Env) map[string]any {
	name := d.OptionName
	if name == "" {
		name = d.App.Name()
	}
	option := map[string]any{"name": name, "app": string(d.App), "methods": d.MethodNames()}
	if d.OptionExtras != nil {
		for key, value := range d.OptionExtras(env) {
			option[key] = value
		}
	}
	return option
}

// Options lists the providers a product accepts, sorted by name as the API returns them.
func Options(env Env, catalog models.ProductCatalog, projectType models.ProjectType) []map[string]any {
	var options []map[string]any
	for _, d := range All() {
		if catalog.Allows(d.App, projectType) {
			options = append(options, d.Option(env))
		}
	}
	slices.SortStableFunc(options, func(a, b map[string]any) int {
		// localeCompare in the TS backend orders letters before case, so "incident.io" sorts among the I's.
		return strings.Compare(strings.ToLower(a["name"].(string)), strings.ToLower(b["name"].(string))) //nolint:forcetypeassert // Option always sets a string name
	})
	return options
}

func quotedList(values []string) string {
	quoted := make([]string, len(values))
	for i, value := range values {
		quoted[i] = "'" + value + "'"
	}
	return strings.Join(quoted, " | ")
}
