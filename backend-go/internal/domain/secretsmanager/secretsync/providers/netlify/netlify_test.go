package netlify

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/provider"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/providertest"
)

func makeSync(t *testing.T, opts provider.Options) *provider.Sync {
	cfg, err := parseConfig(json.RawMessage(`{"accountId":"account-id","siteId":"site-id","context":"all"}`))
	if err != nil {
		t.Fatal(err)
	}
	return &provider.Sync{Environment: "prod", DestinationConfig: cfg, Options: opts,
		Connection: provider.Connection{Method: "access-token", Credentials: json.RawMessage(`{"accessToken":"token"}`)}}
}

func netlify(t *testing.T, existing []variable, fail map[string]int) *providertest.API {
	return providertest.New(t, func(c providertest.Call) providertest.Reply {
		if status, ok := fail[c.Method]; ok {
			return providertest.Reply{Status: status, Body: map[string]any{"message": "rejected"}}
		}
		if c.Method == http.MethodGet {
			return providertest.Reply{Body: existing}
		}
		return providertest.Reply{Body: map[string]any{}}
	})
}

func payloadOf(keys ...string) provider.FlatPayload {
	p := provider.FlatPayload{}
	for _, k := range keys {
		p[k] = provider.SecretEntry{Value: k + "-value"}
	}
	return p
}

func syncErr(t *testing.T, err error) *provider.Error {
	t.Helper()
	var e *provider.Error
	if !errors.As(err, &e) {
		t.Fatalf("want provider.Error, got %v", err)
	}
	return e
}

// Ported from netlify-sync-fns.test.ts.
func TestSyncErrorRetryability(t *testing.T) {
	deletionOff := provider.Options{DisableSecretDeletion: true}
	existing := []variable{{Key: "EXISTING", Values: []variableValue{{Context: "all", Value: "v"}}}}

	e := syncErr(t, destination{}.Sync(context.Background(), netlify(t, nil, map[string]int{"GET": 400}).Deps(), makeSync(t, deletionOff), payloadOf("NEW")))
	if !e.Permanent || e.SecretKey != "" {
		t.Errorf("listing 400: %+v", e)
	}
	e = syncErr(t, destination{}.Sync(context.Background(), netlify(t, nil, map[string]int{"POST": 400}).Deps(), makeSync(t, deletionOff), payloadOf("NEW")))
	if !e.Permanent || e.SecretKey != "NEW" {
		t.Errorf("create 400: %+v", e)
	}
	e = syncErr(t, destination{}.Sync(context.Background(), netlify(t, existing, map[string]int{"PATCH": 400}).Deps(), makeSync(t, deletionOff), payloadOf("EXISTING")))
	if !e.Permanent || e.SecretKey != "EXISTING" {
		t.Errorf("update 400: %+v", e)
	}
	e = syncErr(t, destination{}.Sync(context.Background(), netlify(t, nil, map[string]int{"POST": 500}).Deps(), makeSync(t, deletionOff), payloadOf("NEW")))
	if e.Permanent {
		t.Errorf("server error must retry: %+v", e)
	}
}

func TestSyncCreatesUpdatesAndDeletesContextValues(t *testing.T) {
	a := netlify(t, []variable{
		{Key: "EXISTING", Values: []variableValue{{ID: "1", Context: "all", Value: "old"}}},
		{Key: "STALE", Values: []variableValue{{ID: "2", Context: "all"}, {ID: "3", Context: "dev"}}},
		{Key: "GONE", Values: []variableValue{{ID: "4", Context: "all"}}},
		{Key: "OTHER_CONTEXT", Values: []variableValue{{ID: "5", Context: "dev"}}},
	}, nil)
	if err := (destination{}).Sync(context.Background(), a.Deps(), makeSync(t, provider.Options{}), payloadOf("EXISTING", "NEW")); err != nil {
		t.Fatal(err)
	}
	base := "https://api.netlify.com/api/v1/accounts/account-id/env"
	if got := a.URLs(http.MethodGet); !reflect.DeepEqual(got, []string{base + "?site_id=site-id"}) {
		t.Fatalf("GET %v", got)
	}
	post := a.Calls(http.MethodPost)
	if len(post) != 1 || post[0].URL != base+"?context_name=all&site_id=site-id" || !strings.Contains(post[0].Raw, `"key":"NEW"`) {
		t.Fatalf("POST %v", post)
	}
	if got := a.URLs(http.MethodPatch); !reflect.DeepEqual(got, []string{base + "/EXISTING?context_name=all&site_id=site-id"}) {
		t.Fatalf("PATCH %v", got)
	}
	want := []string{
		base + "/STALE/value/2?context_name=all&site_id=site-id",
		base + "/GONE/value/4?context_name=all&site_id=site-id",
		base + "/GONE?context_name=all&site_id=site-id",
	}
	if got := a.URLs(http.MethodDelete); !reflect.DeepEqual(got, want) {
		t.Fatalf("DELETE %v", got)
	}
}

func TestRateLimitRetriesThenGivesUp(t *testing.T) {
	rateLimitWait = func(int) time.Duration { return 0 }
	t.Cleanup(func() { rateLimitWait = func(s int) time.Duration { return time.Duration(s) * time.Second } })
	a := netlify(t, nil, map[string]int{"GET": 429})
	_, err := destination{}.Get(context.Background(), a.Deps(), makeSync(t, provider.Options{}))
	if err == nil || !strings.Contains(err.Error(), "Netlify rate limit reached. Wait a moment and try again.") || len(a.Calls(http.MethodGet)) != 4 {
		t.Fatalf("err=%v calls=%d", err, len(a.Calls(http.MethodGet)))
	}
}

func TestGetSkipsSecretVariables(t *testing.T) {
	a := netlify(t, []variable{{Key: "A", Values: []variableValue{{Value: "1"}}}, {Key: "S", IsSecret: true}, {Key: "EMPTY"}}, nil)
	got, err := destination{}.Get(context.Background(), a.Deps(), makeSync(t, provider.Options{}))
	if err != nil || !reflect.DeepEqual(got, provider.SecretMap{"A": {Value: "1"}, "EMPTY": {}}) {
		t.Fatalf("got %v %v", got, err)
	}
}

func TestParseConfig(t *testing.T) {
	for _, raw := range []string{`{"accountId":""}`, `{"accountId":"a","context":"nope"}`, `{"accountId":"a","siteId":""}`, `{}`} {
		if _, err := parseConfig(json.RawMessage(raw)); err == nil {
			t.Errorf("accepted %s", raw)
		}
	}
	if out, err := parseConfig(json.RawMessage(`{"accountId":"a"}`)); err != nil || string(out) != `{"accountId":"a"}` {
		t.Fatalf("out=%s err=%v", out, err)
	}
}
