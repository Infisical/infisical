// Package provider is the contract between the secret sync framework and the code that talks to each
// destination. A destination is one package under secretsync/providers/<name> that calls Register from
// init(); the composition root blank-imports the packages, and the framework reaches them only through
// Get and All.
//
// Spec: backend/src/services/secret-sync/secret-sync-fns.ts (SecretSyncFns) and the per-destination
// <name>-sync-fns.ts / <name>-sync-schemas.ts files.
package provider

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"sort"
	"sync"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// SecretEntry is one secret as a destination sees it.
type SecretEntry struct {
	Value                 string
	ID                    string
	Comment               string
	SkipMultilineEncoding *bool
}

// SecretMap is keyed by the name the secret has at the destination.
type SecretMap map[string]SecretEntry

// Payload is the set of secrets a sync run sends. Flatten applies the key schema and fails with a
// non-retryable *Error when two secrets would land on the same name; with disableKeySchema the raw
// keys are used instead.
type Payload interface {
	Flatten(disableKeySchema bool) (SecretMap, error)
}

// FlatPayload is a Payload whose secrets are already keyed by destination name.
type FlatPayload SecretMap

func (p FlatPayload) Flatten(bool) (SecretMap, error) { return SecretMap(p), nil }

// Connection is the app connection a sync authenticates with, credentials decrypted.
type Connection struct {
	ID            uuid.UUID
	OrgID         uuid.UUID
	App           string
	Method        string
	GatewayID     *uuid.UUID
	GatewayPoolID *uuid.UUID
	Credentials   json.RawMessage
	// CredentialsHash identifies the credentials revealed, so a refresh can refuse to overwrite newer ones.
	CredentialsHash string
}

// Options are the sync options every destination shares.
type Options struct {
	KeySchema             string
	DisableSecretDeletion bool
	// AutoRedeployServices is Render's additional sync option.
	AutoRedeployServices bool
}

// Sync is one sync as a destination sees it. DestinationConfig is the JSON the Definition's
// ParseConfig accepted.
type Sync struct {
	ID                uuid.UUID
	ProjectID         string
	Environment       string
	DestinationConfig json.RawMessage
	Options           Options
	Connection        Connection
}

// Deps is what destination code may use. The composition root fills it once.
type Deps struct {
	// HTTPClient goes through the egress policy; every destination request uses it.
	HTTPClient *http.Client
	Logger     *slog.Logger
	// GitHubAppToken returns the API base URL and an installation access token for a GitHub App connection.
	GitHubAppToken func(ctx context.Context, connection Connection) (apiBase, token string, err error)
	// RefreshOAuthToken exchanges an OAuth connection's refresh token, stores the new credentials
	// and returns the new access token.
	RefreshOAuthToken func(ctx context.Context, connection Connection) (accessToken string, err error)
	// GatewayHTTPClient returns a client whose requests reach targetURL's host through the
	// connection's gateway, or a healthy member of its gateway pool.
	GatewayHTTPClient func(ctx context.Context, connection Connection, targetURL string) (*http.Client, error)
}

// ClientFor is the client requests to targetURL go through: the connection's gateway when it has one.
func (d *Deps) ClientFor(ctx context.Context, connection Connection, targetURL string) (*http.Client, error) {
	if connection.GatewayID == nil && connection.GatewayPoolID == nil {
		return d.HTTPClient, nil
	}
	return d.GatewayHTTPClient(ctx, connection, targetURL)
}

// Destination moves secrets to and from one kind of destination.
type Destination interface {
	Sync(ctx context.Context, deps *Deps, s *Sync, payload Payload) error
	// Get returns every secret at the destination, keyed as stored there; the framework filters
	// and strips the key schema.
	Get(ctx context.Context, deps *Deps, s *Sync) (SecretMap, error)
	Remove(ctx context.Context, deps *Deps, s *Sync, payload Payload) error
}

// Definition is everything the framework needs to know about one destination.
type Definition struct {
	Destination Slug
	// Connection is the app connection provider the destination authenticates with.
	Connection string
	// CanImportSecrets: Get is supported, so the initial sync may import and the import route works.
	CanImportSecrets           bool
	CanRemoveSecretsOnDeletion bool
	// KeySchemaUnsupported: a keySchema sync option is dropped instead of validated.
	KeySchemaUnsupported bool
	// DisableSecretDeletionUnsupported: disableSecretDeletion must be false or absent.
	DisableSecretDeletionUnsupported bool
	// ParseConfig validates a destinationConfig and returns it with defaults filled in, as the Zod
	// schema's parse does. Validation failures are *errutil.ValidationError rooted at destinationConfig.
	ParseConfig func(raw json.RawMessage) (json.RawMessage, error)
	// ParseSyncOptions validates the destination's own sync options beyond the shared ones. Nil when
	// the destination has none.
	ParseSyncOptions func(raw json.RawMessage) error
	// DuplicateKey returns the fields that identify where the destination writes, for the duplicate
	// destination check. Nil means every destinationConfig field.
	DuplicateKey func(config json.RawMessage) map[string]any
	// CheckConfig runs before a create or update is saved, with the config that will be stored and
	// a way to reveal the connection (preSaveTransformDestinationConfig in TS). Nil when none.
	CheckConfig func(ctx context.Context, config json.RawMessage, reveal func(ctx context.Context) (Connection, error)) error

	Impl     Destination
	deferred bool
}

// Name is the display name the API uses for the destination.
func (d *Definition) Name() string { return d.Destination.Name() }

// Deferred reports whether the destination is listed but not supported in this version.
func (d *Definition) Deferred() bool { return d.deferred }

// WriteError is the error create, update and sync operations return for a deferred destination.
func (d *Definition) WriteError() error {
	if d != nil && d.deferred {
		return errutil.BadRequest("%s is not supported in this version", d.Name())
	}
	return nil
}

var (
	mu          sync.RWMutex
	definitions = map[Slug]*Definition{}
)

// Register adds a destination. It panics on a malformed or duplicate definition so mistakes fail at boot.
func Register(d Definition) {
	if d.Impl == nil || d.ParseConfig == nil || d.Connection == "" {
		panic(fmt.Sprintf("secret sync provider %q needs Impl, ParseConfig and Connection", d.Destination))
	}
	add(&d)
}

// RegisterDeferred lists a destination whose rows must still read and delete, but which cannot be
// created, updated or synced in this version.
func RegisterDeferred(destination Slug, connection string, canImport, canRemoveOnDeletion bool) {
	add(&Definition{
		Destination: destination, Connection: connection, CanImportSecrets: canImport,
		CanRemoveSecretsOnDeletion: canRemoveOnDeletion, deferred: true,
	})
}

func add(d *Definition) {
	mu.Lock()
	defer mu.Unlock()
	if !d.Destination.IsKnown() {
		panic(fmt.Sprintf("secret sync provider: unknown destination %q", d.Destination))
	}
	if _, dup := definitions[d.Destination]; dup {
		panic(fmt.Sprintf("secret sync provider: destination %q registered twice", d.Destination))
	}
	definitions[d.Destination] = d
}

// Get returns a destination's definition.
func Get(destination Slug) (*Definition, bool) {
	mu.RLock()
	defer mu.RUnlock()
	d, ok := definitions[destination]
	return d, ok
}

// All returns every registered destination sorted by display name, the order the options list uses.
func All() []*Definition {
	mu.RLock()
	defer mu.RUnlock()
	all := make([]*Definition, 0, len(definitions))
	for _, d := range definitions {
		all = append(all, d)
	}
	sort.Slice(all, func(i, j int) bool { return all[i].Name() < all[j].Name() })
	return all
}

// SortedKeys returns the map's keys in order, so destinations write in a stable order.
func SortedKeys(m SecretMap) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}
