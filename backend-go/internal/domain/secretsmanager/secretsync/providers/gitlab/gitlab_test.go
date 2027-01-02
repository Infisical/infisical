package gitlab

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"reflect"
	"strings"
	"testing"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/provider"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/providertest"
)

func makeSync(t *testing.T, raw string, opts provider.Options) *provider.Sync {
	t.Helper()
	cfg, err := parseConfig(json.RawMessage(raw))
	if err != nil {
		t.Fatal(err)
	}
	return &provider.Sync{Environment: "dev", DestinationConfig: cfg, Options: opts, Connection: provider.Connection{
		Method: "access-token", Credentials: json.RawMessage(`{"accessToken":"glpat","instanceUrl":"https://gl.example.com/"}`)}}
}

func api(t *testing.T, existing []variable, fail func(providertest.Call) *providertest.Reply) *providertest.API {
	return providertest.New(t, func(c providertest.Call) providertest.Reply {
		if fail != nil {
			if r := fail(c); r != nil {
				return *r
			}
		}
		if c.Method == http.MethodGet {
			return providertest.Reply{Body: existing}
		}
		return providertest.Reply{Status: http.StatusOK, Body: map[string]any{}}
	})
}

const project = `{"scope":"project","projectId":"42","projectName":"app"}`

func TestSyncCreatesUpdatesAndDeletes(t *testing.T) {
	a := api(t, []variable{
		{Key: "SAME", Value: "same-value", EnvironmentScope: "*"},
		{Key: "CHANGED", Value: "old", EnvironmentScope: "*"},
		{Key: "STALE", Value: "x", EnvironmentScope: "*"},
		{Key: "OTHER_ENV", Value: "x", EnvironmentScope: "prod"},
	}, nil)
	p := provider.FlatPayload{"SAME": {Value: "same-value"}, "CHANGED": {Value: "new"}, "NEW": {Value: "n"}}
	if err := (destination{}).Sync(context.Background(), a.Deps(), makeSync(t, project, provider.Options{}), p); err != nil {
		t.Fatal(err)
	}
	if got := a.URLs(http.MethodPost); !reflect.DeepEqual(got, []string{"https://gl.example.com/api/v4/projects/42/variables"}) {
		t.Fatalf("POST %v", got)
	}
	post := a.Calls(http.MethodPost)[0]
	if post.Body["key"] != "NEW" || post.Body["environment_scope"] != "*" || post.Body["masked_and_hidden"] != false {
		t.Fatalf("POST body %v", post.Body)
	}
	if got := a.URLs(http.MethodPut); !reflect.DeepEqual(got, []string{"https://gl.example.com/api/v4/projects/42/variables/CHANGED"}) {
		t.Fatalf("PUT %v", got)
	}
	if got := a.URLs(http.MethodDelete); len(got) != 1 || !strings.HasSuffix(got[0], "/variables/STALE?filter%5Benvironment_scope%5D=%2A") {
		t.Fatalf("DELETE %v", got)
	}
	if h := post.Header.Get("Private-Token"); h != "glpat" {
		t.Fatalf("token header %q", h)
	}
}

func TestSyncRefusesShortMaskedSecret(t *testing.T) {
	a := api(t, nil, nil)
	s := makeSync(t, `{"scope":"group","groupId":"7","groupName":"g","shouldMaskSecrets":true}`, provider.Options{})
	err := destination{}.Sync(context.Background(), a.Deps(), s, provider.FlatPayload{"SHORT": {Value: "1234567"}})
	var e *provider.Error
	if !errors.As(err, &e) || e.SecretKey != "SHORT" || e.Message != "Secret SHORT is too short to be masked. GitLab requires a minimum of 8 characters for masked secrets." {
		t.Fatalf("got %v", err)
	}
	if len(a.Calls(http.MethodPost)) != 0 {
		t.Fatal("created a variable")
	}
}

func TestListFailureDescribesGitLabError(t *testing.T) {
	a := api(t, nil, func(c providertest.Call) *providertest.Reply {
		return &providertest.Reply{Status: 403, Body: map[string]any{"message": "403 Forbidden"}}
	})
	err := destination{}.Sync(context.Background(), a.Deps(), makeSync(t, project, provider.Options{}), provider.FlatPayload{})
	if err == nil || err.Error() != "Failed to fetch variables: Forbidden. Cause: 403 Forbidden" {
		t.Fatalf("got %v", err)
	}
}

func TestRemoveDeletesOnlyPresentSyncedKeys(t *testing.T) {
	a := api(t, []variable{{Key: "A", EnvironmentScope: "*"}, {Key: "KEEP", EnvironmentScope: "*"}}, nil)
	if err := (destination{}).Remove(context.Background(), a.Deps(), makeSync(t, project, provider.Options{}), provider.FlatPayload{"A": {}, "MISSING": {}}); err != nil {
		t.Fatal(err)
	}
	if got := a.URLs(http.MethodDelete); len(got) != 1 || !strings.Contains(got[0], "/variables/A?") {
		t.Fatalf("DELETE %v", got)
	}
}

func TestParseConfig(t *testing.T) {
	out, err := parseConfig(json.RawMessage(project))
	if err != nil || !strings.Contains(string(out), `"targetEnvironment":"*"`) || !strings.Contains(string(out), `"shouldHideSecrets":false`) {
		t.Fatalf("out=%s err=%v", out, err)
	}
	for _, raw := range []string{`{"scope":"project","projectId":"","projectName":"a"}`, `{"scope":"x"}`, `{"scope":"group","groupId":"1"}`} {
		if _, err := parseConfig(json.RawMessage(raw)); err == nil {
			t.Errorf("accepted %s", raw)
		}
	}
}
