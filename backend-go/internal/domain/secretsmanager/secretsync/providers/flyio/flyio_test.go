package flyio

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/provider"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/providertest"
)

func fly(t *testing.T, setErrors []any) *providertest.API {
	return providertest.New(t, func(c providertest.Call) providertest.Reply {
		q, _ := c.Body["query"].(string)
		switch {
		case strings.Contains(q, "GetAppSecrets"):
			return providertest.Reply{Body: map[string]any{"data": map[string]any{"app": map[string]any{"secrets": []any{
				map[string]any{"name": "KEEP"}, map[string]any{"name": "STALE"}, map[string]any{"name": "OTHER_x"},
			}}}}}
		case strings.Contains(q, "SetAppSecrets"):
			if setErrors != nil {
				return providertest.Reply{Body: map[string]any{"errors": setErrors}}
			}
			return providertest.Reply{Body: map[string]any{"data": map[string]any{"setSecrets": map[string]any{"release": map[string]any{"version": 7}}}}}
		case strings.Contains(q, "GetAppName"):
			return providertest.Reply{Body: map[string]any{"data": map[string]any{"app": map[string]any{"name": "my-app"}}}}
		case strings.Contains(q, "UnsetAppSecrets"):
			return providertest.Reply{Body: map[string]any{"data": map[string]any{"unsetSecrets": map[string]any{"release": map[string]any{"version": 8}}}}}
		case c.Method == http.MethodGet && strings.HasSuffix(c.URL, "/machines"):
			return providertest.Reply{Body: []any{
				map[string]any{"id": "m1", "state": "started", "region": "iad", "config": map[string]any{"image": "x"}},
				map[string]any{"id": "m2", "state": "destroyed", "region": "iad", "config": map[string]any{}},
			}}
		}
		return providertest.Reply{Body: map[string]any{}}
	})
}

func makeSync(opts provider.Options) *provider.Sync {
	return &provider.Sync{Environment: "dev", DestinationConfig: json.RawMessage(`{"appId":"app1"}`), Options: opts,
		Connection: provider.Connection{Credentials: json.RawMessage(`{"accessToken":"tok"}`)}}
}

func queries(a *providertest.API) []string {
	var out []string
	for _, c := range a.Calls(http.MethodPost) {
		if q, ok := c.Body["query"].(string); ok {
			out = append(out, strings.Fields(q)[1])
		}
	}
	return out
}

func TestSync_SetsThenUnsetsStaleKeysMatchingSchema(t *testing.T) {
	a := fly(t, nil)
	if err := (destination{}).Sync(context.Background(), a.Deps(), makeSync(provider.Options{KeySchema: "{{secretKey}}"}), provider.FlatPayload{"KEEP": {Value: "v"}}); err != nil {
		t.Fatal(err)
	}
	var unset map[string]any
	for _, c := range a.Calls(http.MethodPost) {
		if strings.Contains(c.Body["query"].(string), "UnsetAppSecrets") {
			unset = c.Body["variables"].(map[string]any)
		}
	}
	keys, _ := unset["keys"].([]any)
	if len(keys) != 2 {
		t.Fatalf("unset %v (queries %v)", unset, queries(a))
	}
}

func TestSync_GraphQLErrorsFailTheSync(t *testing.T) {
	a := fly(t, []any{map[string]any{"message": "a"}, map[string]any{"message": "b"}})
	err := (destination{}).Sync(context.Background(), a.Deps(), makeSync(provider.Options{}), provider.FlatPayload{"KEEP": {Value: "v"}})
	if err == nil || err.Error() != "Fly.io setSecrets failed: a; b" {
		t.Fatalf("err = %v", err)
	}
}

func TestSync_AutoRedeployUpdatesLiveMachinesWithReleaseVersion(t *testing.T) {
	a := fly(t, nil)
	if err := (destination{}).Sync(context.Background(), a.Deps(), makeSync(provider.Options{AutoRedeploy: true, DisableSecretDeletion: true}), provider.FlatPayload{"KEEP": {Value: "v"}}); err != nil {
		t.Fatal(err)
	}
	var update *providertest.Call
	for _, c := range a.Calls(http.MethodPost) {
		if strings.HasSuffix(c.URL, "/apps/my-app/machines/m1") {
			update = &c
		}
	}
	if update == nil || update.Body["min_secrets_version"] != float64(7) || update.Body["skip_launch"] != false {
		t.Fatalf("machine update %v", update)
	}
	waits := a.URLs(http.MethodGet)
	if len(waits) != 2 || waits[1] != "https://api.machines.dev/v1/apps/my-app/machines/m1/wait?state=started&timeout=60" {
		t.Fatalf("GET %v", waits)
	}
}

func TestParseSyncOptions_RejectsNonBooleanAutoRedeploy(t *testing.T) {
	def, _ := provider.Get(provider.Flyio)
	if err := def.ParseSyncOptions(json.RawMessage(`{"autoRedeploy":"yes"}`)); err == nil || !strings.Contains(err.Error(), "Expected boolean, received string") {
		t.Fatalf("err = %v", err)
	}
	if err := def.ParseSyncOptions(json.RawMessage(`{"autoRedeploy":true}`)); err != nil {
		t.Fatal(err)
	}
}
