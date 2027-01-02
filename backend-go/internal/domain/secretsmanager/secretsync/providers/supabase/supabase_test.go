package supabase

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"testing"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/provider"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/providertest"
)

func makeSync(t *testing.T, opts provider.Options) *provider.Sync {
	cfg, err := parseConfig(json.RawMessage(`{"projectId":"ref","projectName":"Proj"}`))
	if err != nil {
		t.Fatal(err)
	}
	return &provider.Sync{Environment: "dev", DestinationConfig: cfg, Options: opts,
		Connection: provider.Connection{Method: "access-token", Credentials: json.RawMessage(`{"accessKey":"sbp"}`)}}
}

func supabase(t *testing.T, existing []secret, deleteStatus int) *providertest.API {
	return providertest.New(t, func(c providertest.Call) providertest.Reply {
		switch c.Method {
		case http.MethodGet:
			return providertest.Reply{Body: existing}
		case http.MethodDelete:
			if deleteStatus != 0 {
				return providertest.Reply{Status: deleteStatus, Body: map[string]any{"message": "no"}}
			}
		}
		return providertest.Reply{Body: map[string]any{}}
	})
}

func TestSyncBatchesCreatesAndKeepsInternalSecrets(t *testing.T) {
	a := supabase(t, []secret{{Name: "SUPABASE_URL"}, {Name: "STALE"}, {Name: "KEEP"}}, 0)
	p := provider.FlatPayload{"KEEP": {Value: "k"}}
	for i := 0; i < 150; i++ {
		p[fmt.Sprintf("S%03d", i)] = provider.SecretEntry{Value: "v"}
	}
	if err := (destination{}).Sync(context.Background(), a.Deps(), makeSync(t, provider.Options{}), p); err != nil {
		t.Fatal(err)
	}
	posts := a.Calls(http.MethodPost)
	if len(posts) != 2 || posts[0].URL != "https://api.supabase.com/v1/projects/ref/secrets" {
		t.Fatalf("POSTs %d", len(posts))
	}
	dels := a.Calls(http.MethodDelete)
	if len(dels) != 1 || dels[0].Raw != `["STALE"]` {
		t.Fatalf("DELETEs %+v", dels)
	}
}

func TestDeleteFailureNamesFirstKeyOfBatch(t *testing.T) {
	a := supabase(t, []secret{{Name: "A"}, {Name: "B"}}, http.StatusBadRequest)
	err := destination{}.Remove(context.Background(), a.Deps(), makeSync(t, provider.Options{}), provider.FlatPayload{"A": {}, "B": {}})
	var e *provider.Error
	if !errors.As(err, &e) || e.SecretKey != "A" {
		t.Fatalf("got %v", err)
	}
}

func TestImportUnsupported(t *testing.T) {
	if _, err := (destination{}).Get(context.Background(), nil, nil); err == nil || err.Error() != "Supabase does not support importing secrets." {
		t.Fatalf("got %v", err)
	}
}

func TestParseConfig(t *testing.T) {
	for _, raw := range []string{`{"projectId":"","projectName":"p"}`, `{"projectId":"p"}`} {
		if _, err := parseConfig(json.RawMessage(raw)); err == nil {
			t.Errorf("accepted %s", raw)
		}
	}
}
