package externalinfisical

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/provider"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/providertest"
)

func remote(t *testing.T, batchStatus int) *providertest.API {
	return providertest.New(t, func(c providertest.Call) providertest.Reply {
		switch {
		case strings.HasSuffix(c.URL, "/universal-auth/login"):
			return providertest.Reply{Body: map[string]any{"accessToken": "at"}}
		case c.Method == http.MethodGet:
			return providertest.Reply{Body: map[string]any{"secrets": []any{
				map[string]any{"secretKey": "SAME", "secretValue": "v"}, map[string]any{"secretKey": "CHANGED", "secretValue": "old"},
				map[string]any{"secretKey": "STALE", "secretValue": "s"},
			}}}
		}
		if batchStatus != 0 {
			return providertest.Reply{Status: batchStatus, Body: map[string]any{"message": "remote says no"}}
		}
		return providertest.Reply{Body: map[string]any{}}
	})
}

func makeSync(opts provider.Options) *provider.Sync {
	return &provider.Sync{Environment: "dev", Options: opts,
		DestinationConfig: json.RawMessage(`{"projectId":"p","environment":"prod","secretPath":"/"}`),
		Connection:        provider.Connection{Credentials: json.RawMessage(`{"instanceUrl":"https://other.example.com/","machineIdentityClientId":"id","machineIdentityClientSecret":"sec"}`)}}
}

func TestSync_CreatesChangedOnlyAndDeletesStale(t *testing.T) {
	a := remote(t, 0)
	err := (destination{}).Sync(context.Background(), a.Deps(), makeSync(provider.Options{}), provider.FlatPayload{"SAME": {Value: "v"}, "CHANGED": {Value: "new"}, "NEW": {Value: "n"}})
	if err != nil {
		t.Fatal(err)
	}
	if got := a.URLs(http.MethodGet)[0]; got != "https://other.example.com/api/v3/secrets/raw?environment=prod&secretPath=%2F&workspaceId=p" {
		t.Fatalf("GET %s", got)
	}
	for method, key := range map[string]string{http.MethodPost: "NEW", http.MethodPatch: "CHANGED", http.MethodDelete: "STALE"} {
		var calls []providertest.Call
		for _, c := range a.Calls(method) {
			if strings.HasSuffix(c.URL, "/api/v3/secrets/batch/raw") {
				calls = append(calls, c)
			}
		}
		if len(calls) != 1 {
			t.Fatalf("%s calls %d", method, len(calls))
		}
		secrets := calls[0].Body["secrets"].([]any)
		if len(secrets) != 1 || secrets[0].(map[string]any)["secretKey"] != key {
			t.Fatalf("%s secrets %v", method, secrets)
		}
	}
	if got := a.Calls(http.MethodPatch)[0].Header.Get("Authorization"); got != "Bearer at" {
		t.Fatalf("auth %q", got)
	}
}

func TestSync_ClientErrorIsPermanentWithRemoteMessage(t *testing.T) {
	err := (destination{}).Sync(context.Background(), remote(t, 403).Deps(), makeSync(provider.Options{}), provider.FlatPayload{"NEW": {Value: "n"}})
	var syncErr *provider.Error
	if !errorsAs(err, &syncErr) || !syncErr.Permanent || syncErr.Message != "remote says no" {
		t.Fatalf("err = %#v", err)
	}
}

func TestSync_RateLimitIsRetried(t *testing.T) {
	err := (destination{}).Sync(context.Background(), remote(t, 429).Deps(), makeSync(provider.Options{}), provider.FlatPayload{"NEW": {Value: "n"}})
	var syncErr *provider.Error
	if !errorsAs(err, &syncErr) || syncErr.Permanent {
		t.Fatalf("err = %#v", err)
	}
}

func TestGet_ReturnsRemoteSecrets(t *testing.T) {
	got, err := (destination{}).Get(context.Background(), remote(t, 0).Deps(), makeSync(provider.Options{}))
	if err != nil || len(got) != 3 || got["CHANGED"].Value != "old" {
		t.Fatalf("got %v err %v", got, err)
	}
}

func errorsAs(err error, target **provider.Error) bool {
	e, ok := err.(*provider.Error)
	if ok {
		*target = e
	}
	return ok
}
