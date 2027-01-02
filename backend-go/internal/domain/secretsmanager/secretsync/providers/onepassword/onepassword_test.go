package onepassword

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/provider"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/providertest"
)

func vault(t *testing.T) *providertest.API {
	return providertest.New(t, func(c providertest.Call) providertest.Reply {
		switch {
		case c.Method == http.MethodGet && strings.HasSuffix(c.URL, "/items"):
			return providertest.Reply{Body: []any{
				map[string]any{"id": "i1", "title": "KEEP", "category": "API_CREDENTIAL"},
				map[string]any{"id": "i2", "title": "STALE", "category": "API_CREDENTIAL"},
				map[string]any{"id": "i3", "title": "KEEP", "category": "API_CREDENTIAL"},
				map[string]any{"id": "i4", "title": "LOGIN", "category": "LOGIN"},
			}}
		case c.Method == http.MethodGet:
			id := c.URL[strings.LastIndex(c.URL, "/")+1:]
			return providertest.Reply{Body: map[string]any{"id": id, "title": id, "fields": []any{
				map[string]any{"id": "f-" + id, "label": "value", "value": "v-" + id},
				map[string]any{"id": "note", "label": "notes", "value": "n"},
			}}}
		}
		return providertest.Reply{Body: map[string]any{}}
	})
}

func makeSync(t *testing.T, opts provider.Options) *provider.Sync {
	cfg, err := parseConfig(json.RawMessage(`{"vaultId":" v1 "}`))
	if err != nil {
		t.Fatal(err)
	}
	return &provider.Sync{Environment: "dev", DestinationConfig: cfg, Options: opts,
		Connection: provider.Connection{Credentials: json.RawMessage(`{"instanceUrl":"https://op.example.com/","apiToken":"tok"}`)}}
}

func TestParseConfig_RequiresVault(t *testing.T) {
	if _, err := parseConfig(json.RawMessage(`{"vaultId":"  "}`)); err == nil || !strings.Contains(err.Error(), "Vault required") {
		t.Fatalf("err = %v", err)
	}
}

func TestSync_UpdatesCreatesAndDeletesStaleAndDuplicates(t *testing.T) {
	a := vault(t)
	err := (destination{}).Sync(context.Background(), a.Deps(), makeSync(t, provider.Options{}), provider.FlatPayload{"KEEP": {Value: "new"}, "NEW": {Value: "n"}})
	if err != nil {
		t.Fatal(err)
	}
	put := a.Calls(http.MethodPut)
	if len(put) != 1 || put[0].URL != "https://op.example.com/v1/vaults/v1/items/i1" {
		t.Fatalf("PUT %v", a.URLs(http.MethodPut))
	}
	fields := put[0].Body["fields"].([]any)
	if len(fields) != 2 || fields[1].(map[string]any)["value"] != "new" || fields[0].(map[string]any)["label"] != "notes" {
		t.Fatalf("fields %v", fields)
	}
	if post := a.Calls(http.MethodPost); len(post) != 1 || post[0].Body["title"] != "NEW" {
		t.Fatalf("POST %v", post)
	}
	deleted := strings.Join(a.URLs(http.MethodDelete), ",")
	if !strings.Contains(deleted, "/items/i2") || !strings.Contains(deleted, "/items/i3") || len(a.Calls(http.MethodDelete)) != 2 {
		t.Fatalf("DELETE %s", deleted)
	}
}

func TestSync_DeletionDisabledKeepsItems(t *testing.T) {
	a := vault(t)
	if err := (destination{}).Sync(context.Background(), a.Deps(), makeSync(t, provider.Options{DisableSecretDeletion: true}), provider.FlatPayload{}); err != nil {
		t.Fatal(err)
	}
	if n := len(a.Calls(http.MethodDelete)); n != 0 {
		t.Fatalf("deleted %d items", n)
	}
}

func TestGet_ReturnsValueFieldByTitle(t *testing.T) {
	got, err := (destination{}).Get(context.Background(), vault(t).Deps(), makeSync(t, provider.Options{}))
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 || got["KEEP"].Value != "v-i1" || got["STALE"].Value != "v-i2" {
		t.Fatalf("got %v", got)
	}
}

func TestRemove_DeletesOnlyPayloadItems(t *testing.T) {
	a := vault(t)
	if err := (destination{}).Remove(context.Background(), a.Deps(), makeSync(t, provider.Options{}), provider.FlatPayload{"KEEP": {}}); err != nil {
		t.Fatal(err)
	}
	if urls := a.URLs(http.MethodDelete); len(urls) != 1 || !strings.HasSuffix(urls[0], "/items/i1") {
		t.Fatalf("DELETE %v", urls)
	}
}
