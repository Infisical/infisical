package terraformcloud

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
		Connection: provider.Connection{Method: "api-token", Credentials: json.RawMessage(`{"apiToken":"tfc"}`)}}
}

func tfc(t *testing.T) *providertest.API {
	return providertest.New(t, func(c providertest.Call) providertest.Reply {
		if c.Method != http.MethodGet {
			return providertest.Reply{Body: map[string]any{}}
		}
		if strings.Contains(c.URL, "page=2") {
			return providertest.Reply{Body: map[string]any{"data": []any{map[string]any{"id": "var-2", "attributes": map[string]any{"key": "STALE"}}}, "links": map[string]any{"next": nil}}}
		}
		return providertest.Reply{Body: map[string]any{
			"data":  []any{map[string]any{"id": "var-1", "attributes": map[string]any{"key": "KEEP"}}},
			"links": map[string]any{"next": "https://app.terraform.io/api/v2/workspaces/ws-1/vars?page=2"},
		}}
	})
}

const workspace = `{"scope":"workspace","workspaceName":"w","workspaceId":"ws-1","category":"env"}`

func TestSyncCreatesUpdatesAndDeletesAcrossPages(t *testing.T) {
	a := tfc(t)
	p := provider.FlatPayload{"KEEP": {Value: "k", Comment: strings.Repeat("x", 600)}, "NEW": {Value: "n"}}
	if err := (destination{}).Sync(context.Background(), a.Deps(), makeSync(t, workspace, provider.Options{}), p); err != nil {
		t.Fatal(err)
	}
	base := "https://app.terraform.io/api/v2/workspaces/ws-1/vars"
	if got := a.URLs(http.MethodPatch); !reflect.DeepEqual(got, []string{base + "/var-1"}) {
		t.Fatalf("PATCH %v", got)
	}
	attrs := a.Calls(http.MethodPatch)[0].Body["data"].(map[string]any)["attributes"].(map[string]any)
	if len(attrs["description"].(string)) != 512 || attrs["category"] != "env" {
		t.Fatalf("attributes %v", attrs)
	}
	post := a.Calls(http.MethodPost)[0].Body["data"].(map[string]any)["attributes"].(map[string]any)
	if post["key"] != "NEW" || post["sensitive"] != true {
		t.Fatalf("POST attributes %v", post)
	}
	if got := a.URLs(http.MethodDelete); !reflect.DeepEqual(got, []string{base + "/var-2"}) {
		t.Fatalf("DELETE %v", got)
	}
}

func TestVariableSetRemoveDeletesOnlySynced(t *testing.T) {
	a := tfc(t)
	s := makeSync(t, `{"scope":"variable-set","variableSetName":"v","variableSetId":"varset-1","category":"terraform"}`, provider.Options{})
	if err := (destination{}).Remove(context.Background(), a.Deps(), s, provider.FlatPayload{"KEEP": {}}); err != nil {
		t.Fatal(err)
	}
	if got := a.URLs(http.MethodDelete); !reflect.DeepEqual(got, []string{"https://app.terraform.io/api/v2/varsets/varset-1/relationships/vars/var-1"}) {
		t.Fatalf("DELETE %v", got)
	}
}

func TestParseConfig(t *testing.T) {
	for _, raw := range []string{`{"scope":"workspace","workspaceName":"w","workspaceId":"","category":"env"}`, `{"scope":"workspace","workspaceName":"w","workspaceId":"i","category":"x"}`, `{"scope":"nope"}`} {
		if _, err := parseConfig(json.RawMessage(raw)); err == nil {
			t.Errorf("accepted %s", raw)
		}
	}
}
