package render

import (
	"context"
	"encoding/json"
	"net/http"
	"reflect"
	"strings"
	"testing"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/provider"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/providertest"
)

func makeSync(t *testing.T, raw string, opts provider.Options) *provider.Sync {
	cfg, err := parseConfig(json.RawMessage(raw))
	if err != nil {
		t.Fatal(err)
	}
	return &provider.Sync{Environment: "dev", DestinationConfig: cfg, Options: opts,
		Connection: provider.Connection{Method: "api-key", Credentials: json.RawMessage(`{"apiKey":"rnd"}`)}}
}

const service = `{"scope":"service","serviceId":"srv-1","type":"env"}`
const group = `{"scope":"environment-group","environmentGroupId":"evg-1","type":"env"}`

func TestServiceSyncPutsWholeListFollowingCursor(t *testing.T) {
	a := providertest.New(t, func(c providertest.Call) providertest.Reply {
		switch {
		case c.Method == http.MethodGet && !strings.Contains(c.URL, "cursor="):
			return providertest.Reply{Body: []any{map[string]any{"envVar": map[string]any{"key": "KEEP", "value": "old"}, "cursor": "c1"}}}
		case c.Method == http.MethodGet:
			return providertest.Reply{Body: []any{map[string]any{"envVar": map[string]any{"key": "STALE", "value": "s"}, "cursor": ""}}}
		}
		return providertest.Reply{Body: map[string]any{}}
	})
	s := makeSync(t, service, provider.Options{AutoRedeployServices: true})
	if err := (destination{}).Sync(context.Background(), a.Deps(), s, provider.FlatPayload{"KEEP": {Value: "new"}, "EMPTY": {Value: ""}}); err != nil {
		t.Fatal(err)
	}
	puts := a.Calls(http.MethodPut)
	if len(puts) != 1 || puts[0].URL != "https://api.render.com/v1/services/srv-1/env-vars" || puts[0].Raw != `[{"key":"KEEP","value":"new"}]` {
		t.Fatalf("PUT %+v", puts)
	}
	if got := a.URLs(http.MethodPost); !reflect.DeepEqual(got, []string{"https://api.render.com/v1/services/srv-1/deploys"}) {
		t.Fatalf("POST %v", got)
	}
	if len(a.Calls(http.MethodDelete)) != 0 {
		t.Fatal("service scope deletes through the PUT")
	}
}

func TestGroupSyncPutsEachVarAndDeletesStale(t *testing.T) {
	a := providertest.New(t, func(c providertest.Call) providertest.Reply {
		if c.Method == http.MethodGet {
			return providertest.Reply{Body: map[string]any{
				"envVars":      []any{map[string]any{"key": "STALE", "value": "s"}, map[string]any{"key": "UNMANAGED", "value": "u"}},
				"serviceLinks": []any{map[string]any{"id": "srv-a"}, map[string]any{"id": "srv-b"}},
			}}
		}
		return providertest.Reply{Body: map[string]any{}}
	})
	s := makeSync(t, group, provider.Options{KeySchema: "ST{{secretKey}}", AutoRedeployServices: true})
	if err := (destination{}).Sync(context.Background(), a.Deps(), s, provider.FlatPayload{"STNEW": {Value: "n"}}); err != nil {
		t.Fatal(err)
	}
	wantPut := []string{"https://api.render.com/v1/env-groups/evg-1/env-vars/UNMANAGED", "https://api.render.com/v1/env-groups/evg-1/env-vars/STNEW"}
	if got := a.URLs(http.MethodPut); !reflect.DeepEqual(got, wantPut) {
		t.Fatalf("PUT %v", got)
	}
	if got := a.URLs(http.MethodDelete); !reflect.DeepEqual(got, []string{"https://api.render.com/v1/env-groups/evg-1/env-vars/STALE"}) {
		t.Fatalf("DELETE %v", got)
	}
	if got := a.URLs(http.MethodPost); len(got) != 2 || !strings.Contains(got[1], "/services/srv-b/deploys") {
		t.Fatalf("POST %v", got)
	}
}

func TestRateLimitedRequestsRetry(t *testing.T) {
	retryWait = 0
	n := 0
	a := providertest.New(t, func(c providertest.Call) providertest.Reply {
		n++
		if n < 3 {
			return providertest.Reply{Status: http.StatusTooManyRequests}
		}
		return providertest.Reply{Body: map[string]any{"envVars": []any{map[string]any{"key": "A", "value": "1"}}}}
	})
	got, err := destination{}.Get(context.Background(), a.Deps(), makeSync(t, group, provider.Options{}))
	if err != nil || got["A"].Value != "1" {
		t.Fatalf("got %v %v", got, err)
	}
}

func TestParseConfig(t *testing.T) {
	for _, raw := range []string{`{"scope":"service","serviceId":"","type":"env"}`, `{"scope":"service","serviceId":"s","type":"yaml"}`, `{"scope":"other"}`} {
		if _, err := parseConfig(json.RawMessage(raw)); err == nil {
			t.Errorf("accepted %s", raw)
		}
	}
}

func TestParseSyncOptions(t *testing.T) {
	for _, raw := range []string{`{}`, `{"autoRedeployServices":true}`, `{"autoRedeployServices":false,"keySchema":"X"}`} {
		if err := parseSyncOptions(json.RawMessage(raw)); err != nil {
			t.Errorf("refused %s: %v", raw, err)
		}
	}
	if err := parseSyncOptions(json.RawMessage(`{"autoRedeployServices":"yes"}`)); err == nil {
		t.Fatalf("accepted a string autoRedeployServices: %v", err)
	}
}
