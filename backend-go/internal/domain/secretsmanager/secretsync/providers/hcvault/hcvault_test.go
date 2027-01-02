package hcvault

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

func vault(t *testing.T, version string, data map[string]string) *providertest.API {
	return providertest.New(t, func(c providertest.Call) providertest.Reply {
		switch {
		case strings.HasSuffix(c.URL, "/v1/sys/mounts"):
			return providertest.Reply{Body: map[string]any{"data": map[string]any{"secret/": map[string]any{"options": map[string]any{"version": version}}}}}
		case strings.HasSuffix(c.URL, "/approle/login"):
			return providertest.Reply{Body: map[string]any{"auth": map[string]any{"client_token": "approle-token"}}}
		case c.Method == http.MethodGet && data == nil:
			return providertest.Reply{Status: 404, Body: map[string]any{"errors": []string{}}}
		case c.Method == http.MethodGet && version == "2":
			return providertest.Reply{Body: map[string]any{"data": map[string]any{"data": data}}}
		case c.Method == http.MethodGet:
			return providertest.Reply{Body: map[string]any{"data": data}}
		}
		return providertest.Reply{Status: http.StatusNoContent}
	})
}

func makeSync(t *testing.T, method string, opts provider.Options) *provider.Sync {
	cfg, err := parseConfig(json.RawMessage(`{"mount":"secret","path":"/app/config/"}`))
	if err != nil {
		t.Fatal(err)
	}
	return &provider.Sync{Environment: "dev", DestinationConfig: cfg, Options: opts, Connection: provider.Connection{Method: method,
		Credentials: json.RawMessage(`{"instanceUrl":"https://vault.example.com/","namespace":"team","accessToken":"tok","roleId":"r","secretId":"s"}`)}}
}

func TestSyncWritesWholePathOnKV2(t *testing.T) {
	a := vault(t, "2", map[string]string{"KEEP": "same", "STALE": "x"})
	if err := (destination{}).Sync(context.Background(), a.Deps(), makeSync(t, "access-token", provider.Options{}), provider.FlatPayload{"KEEP": {Value: "same"}, "NEW": {Value: "n"}}); err != nil {
		t.Fatal(err)
	}
	posts := a.Calls(http.MethodPost)
	if len(posts) != 1 || posts[0].URL != "https://vault.example.com/v1/secret/data/app/config" {
		t.Fatalf("POSTs %v", a.URLs(http.MethodPost))
	}
	if !reflect.DeepEqual(posts[0].Body, map[string]any{"data": map[string]any{"KEEP": "same", "NEW": "n"}}) {
		t.Fatalf("body %v", posts[0].Body)
	}
	if posts[0].Header.Get("X-Vault-Token") != "tok" || posts[0].Header.Get("X-Vault-Namespace") != "team" {
		t.Fatalf("headers %v", posts[0].Header)
	}
}

func TestSyncSkipsWriteWhenNothingChanged(t *testing.T) {
	a := vault(t, "1", map[string]string{"A": "1"})
	if err := (destination{}).Sync(context.Background(), a.Deps(), makeSync(t, "app-role", provider.Options{}), provider.FlatPayload{"A": {Value: "1"}}); err != nil {
		t.Fatal(err)
	}
	if n := len(a.Calls(http.MethodPost)); n != 1 { // the AppRole login only
		t.Fatalf("POSTs %v", a.URLs(http.MethodPost))
	}
	if got := a.Calls(http.MethodGet)[0].Header.Get("X-Vault-Token"); got != "approle-token" {
		t.Fatalf("token %q", got)
	}
}

func TestSyncCreatesMissingPathOnKV1AndDeletesWhenEmpty(t *testing.T) {
	a := vault(t, "1", nil)
	if err := (destination{}).Sync(context.Background(), a.Deps(), makeSync(t, "access-token", provider.Options{}), provider.FlatPayload{"A": {Value: "1"}}); err != nil {
		t.Fatal(err)
	}
	if got := a.Calls(http.MethodPost); len(got) != 1 || got[0].URL != "https://vault.example.com/v1/secret/app/config" || got[0].Body["A"] != "1" {
		t.Fatalf("POSTs %v", got)
	}

	b := vault(t, "1", map[string]string{"A": "1"})
	if err := (destination{}).Remove(context.Background(), b.Deps(), makeSync(t, "access-token", provider.Options{}), provider.FlatPayload{"A": {}}); err != nil {
		t.Fatal(err)
	}
	if got := b.URLs(http.MethodDelete); !reflect.DeepEqual(got, []string{"https://vault.example.com/v1/secret/app/config"}) {
		t.Fatalf("DELETEs %v", got)
	}
}

func TestGetAndMissingMount(t *testing.T) {
	a := vault(t, "2", map[string]string{"A": "1"})
	got, err := destination{}.Get(context.Background(), a.Deps(), makeSync(t, "access-token", provider.Options{}))
	if err != nil || got["A"].Value != "1" {
		t.Fatalf("got %v %v", got, err)
	}
	s := makeSync(t, "access-token", provider.Options{})
	s.DestinationConfig = json.RawMessage(`{"mount":"other","path":"p"}`)
	if _, err := (destination{}).Get(context.Background(), a.Deps(), s); err == nil || err.Error() != "Mount 'other' not found" {
		t.Fatalf("got %v", err)
	}
}

func TestParseConfig(t *testing.T) {
	out, err := parseConfig(json.RawMessage(`{"mount":" secret ","path":"//a/b//"}`))
	if err != nil || string(out) != `{"mount":"secret","path":"a/b"}` {
		t.Fatalf("out=%s err=%v", out, err)
	}
	for _, raw := range []string{`{"mount":"","path":"a"}`, `{"mount":"m","path":"a//b"}`, `{"mount":"m","path":"a b"}`, `{"path":"a"}`} {
		if _, err := parseConfig(json.RawMessage(raw)); err == nil {
			t.Errorf("accepted %s", raw)
		}
	}
}
