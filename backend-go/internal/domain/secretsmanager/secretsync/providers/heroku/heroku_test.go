package heroku

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"reflect"
	"testing"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/provider"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/providertest"
)

func heroku(t *testing.T, current map[string]any, patchStatus int) *providertest.API {
	return providertest.New(t, func(c providertest.Call) providertest.Reply {
		if c.Method == http.MethodGet {
			return providertest.Reply{Body: current}
		}
		return providertest.Reply{Status: patchStatus, Body: map[string]any{}}
	})
}

func makeSync(t *testing.T, opts provider.Options) *provider.Sync {
	cfg, err := parseConfig(json.RawMessage(`{"app":" my app ","appName":"My App"}`))
	if err != nil {
		t.Fatal(err)
	}
	return &provider.Sync{Environment: "dev", DestinationConfig: cfg, Options: opts,
		Connection: provider.Connection{Method: "auth-token", Credentials: json.RawMessage(`{"authToken":"tok"}`)}}
}

func TestSyncPatchesValuesAndNullsStaleVars(t *testing.T) {
	a := heroku(t, map[string]any{"STALE": "x", "KEEP": "y", "OTHER": "z"}, 200)
	s := makeSync(t, provider.Options{KeySchema: "{{secretKey}}"})
	if err := (destination{}).Sync(context.Background(), a.Deps(), s, provider.FlatPayload{"KEEP": {Value: "new"}}); err != nil {
		t.Fatal(err)
	}
	patch := a.Calls(http.MethodPatch)
	if len(patch) != 1 || patch[0].URL != "https://api.heroku.com/apps/my%20app/config-vars" {
		t.Fatalf("PATCH %v", a.URLs(http.MethodPatch))
	}
	want := map[string]any{"KEEP": "new", "STALE": nil, "OTHER": nil}
	if !reflect.DeepEqual(patch[0].Body, want) {
		t.Fatalf("body %v", patch[0].Body)
	}
}

func TestSyncWithDeletionDisabledSkipsRead(t *testing.T) {
	a := heroku(t, map[string]any{"STALE": "x"}, 200)
	if err := (destination{}).Sync(context.Background(), a.Deps(), makeSync(t, provider.Options{DisableSecretDeletion: true}), provider.FlatPayload{"A": {Value: "1"}}); err != nil {
		t.Fatal(err)
	}
	if len(a.Calls(http.MethodGet)) != 0 || !reflect.DeepEqual(a.Calls(http.MethodPatch)[0].Body, map[string]any{"A": "1"}) {
		t.Fatalf("calls %v", a.Calls(""))
	}
}

func TestSyncFailureIsBatchUpdate(t *testing.T) {
	a := heroku(t, map[string]any{}, 422)
	err := destination{}.Sync(context.Background(), a.Deps(), makeSync(t, provider.Options{}), provider.FlatPayload{"A": {Value: "1"}})
	var e *provider.Error
	if !errors.As(err, &e) || e.SecretKey != "batch_update" || provider.StatusOf(err) != 422 {
		t.Fatalf("got %v", err)
	}
}

func TestGetSkipsEmptyValuesAndRemoveOnlyPresentKeys(t *testing.T) {
	a := heroku(t, map[string]any{"A": "1", "EMPTY": "", "B": "2"}, 200)
	got, err := destination{}.Get(context.Background(), a.Deps(), makeSync(t, provider.Options{}))
	if err != nil || len(got) != 2 || got["A"].Value != "1" {
		t.Fatalf("got %v %v", got, err)
	}
	if err := (destination{}).Remove(context.Background(), a.Deps(), makeSync(t, provider.Options{}), provider.FlatPayload{"A": {}, "MISSING": {}}); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(a.Calls(http.MethodPatch)[0].Body, map[string]any{"A": nil}) {
		t.Fatalf("remove body %v", a.Calls(http.MethodPatch)[0].Body)
	}
	b := heroku(t, map[string]any{"A": "1"}, 200)
	if err := (destination{}).Remove(context.Background(), b.Deps(), makeSync(t, provider.Options{}), provider.FlatPayload{"NONE": {}}); err != nil || len(b.Calls(http.MethodPatch)) != 0 {
		t.Fatalf("unexpected patch, err=%v", err)
	}
}

func TestParseConfigRejectsBlank(t *testing.T) {
	for _, raw := range []string{`{"app":"  ","appName":"a"}`, `{"app":"a"}`} {
		if _, err := parseConfig(json.RawMessage(raw)); err == nil {
			t.Errorf("accepted %s", raw)
		}
	}
}
