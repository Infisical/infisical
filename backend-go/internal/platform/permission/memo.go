package permission

import (
	"context"
	"encoding/json"
	"net/http"
	"sync"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/permission/casl"
)

type requestMemoKey struct{}

// requestMemo holds the permissions resolved during one request. Handlers and the services they call
// ask for the same project permission several times; each answer is resolved once.
type requestMemo struct {
	mu      sync.Mutex
	entries map[any]*memoEntry
}

type memoEntry struct {
	once  sync.Once
	value any
	err   error
}

// WithRequestMemo returns a context in which permission lookups are resolved once per key. It must
// cover a single request: a permission is not re-read for as long as the context is used.
func WithRequestMemo(ctx context.Context) context.Context {
	return context.WithValue(ctx, requestMemoKey{}, &requestMemo{entries: map[any]*memoEntry{}})
}

// RequestMemo is HTTP middleware that gives every request its own memo.
func RequestMemo(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		next.ServeHTTP(w, r.WithContext(WithRequestMemo(r.Context())))
	})
}

type projectMemoKey struct {
	projectID   string
	actor       auth.ActorType
	actorID     uuid.UUID
	authMethod  auth.ActorAuthMethod
	projectType ActionProjectType
	orgID       uuid.UUID
}

// memoize resolves the key once per request memo. Failures are remembered too, as a refusal does not
// change within a request. Without a memo in ctx it resolves every time.
func memoize[T any](ctx context.Context, key any, resolve func() (T, error)) (T, error) {
	memo, ok := ctx.Value(requestMemoKey{}).(*requestMemo)
	if !ok {
		return resolve()
	}
	memo.mu.Lock()
	entry, found := memo.entries[key]
	if !found {
		entry = &memoEntry{}
		memo.entries[key] = entry
	}
	memo.mu.Unlock()

	entry.once.Do(func() { entry.value, entry.err = resolve() })
	value, _ := entry.value.(T)
	return value, entry.err
}

// faithfulAbility builds the TS-equivalent ability from the merged rules of an actor's grants.
func faithfulAbility(rulesJSON []byte, identity casl.TemplateIdentity) (*casl.Ability, error) {
	var rules []casl.Rule
	if err := json.Unmarshal(rulesJSON, &rules); err != nil {
		return nil, err
	}
	interpolated, err := casl.Interpolate(casl.MergeRules(rules), identity)
	if err != nil {
		return nil, err
	}
	return casl.NewAbility(interpolated)
}
