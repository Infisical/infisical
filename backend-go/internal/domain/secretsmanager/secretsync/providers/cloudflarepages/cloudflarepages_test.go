package cloudflarepages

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

func pages(t *testing.T) *providertest.API {
	return providertest.New(t, func(c providertest.Call) providertest.Reply {
		if c.Method == http.MethodGet {
			return providertest.Reply{Body: map[string]any{"result": map[string]any{"deployment_configs": map[string]any{"production": map[string]any{"env_vars": map[string]any{
				"KEEP": map[string]any{"type": "secret_text"}, "STALE": map[string]any{"type": "secret_text"},
				"TEXT": map[string]any{"type": "plain_text"},
			}}}}}}
		}
		return providertest.Reply{Body: map[string]any{}}
	})
}

func makeSync(variableType string, opts provider.Options) *provider.Sync {
	cfg := `{"projectName":"site","environment":"production"` + variableType + `}`
	return &provider.Sync{Environment: "dev", DestinationConfig: json.RawMessage(cfg), Options: opts,
		Connection: provider.Connection{Credentials: json.RawMessage(`{"accountId":"acc","apiToken":"tok"}`)}}
}

func envVars(a *providertest.API) map[string]any {
	return a.Calls(http.MethodPatch)[0].Body["deployment_configs"].(map[string]any)["production"].(map[string]any)["env_vars"].(map[string]any)
}

func TestSync_DefaultTypeSkipsTypeClashesAndDeletesStaleSecrets(t *testing.T) {
	a := pages(t)
	if err := (destination{}).Sync(context.Background(), a.Deps(), makeSync("", provider.Options{}), provider.FlatPayload{"KEEP": {Value: "v"}, "TEXT": {Value: "t"}}); err != nil {
		t.Fatal(err)
	}
	if got := a.URLs(http.MethodPatch); len(got) != 1 || got[0] != "https://api.cloudflare.com/client/v4/accounts/acc/pages/projects/site" {
		t.Fatalf("PATCH %v", got)
	}
	want := map[string]any{"KEEP": map[string]any{"type": "secret_text", "value": "v"}, "STALE": nil}
	if got := envVars(a); !reflect.DeepEqual(got, want) {
		t.Fatalf("env_vars %v", got)
	}
}

func TestSync_ExplicitTypeClashFailsWithoutWriting(t *testing.T) {
	a := pages(t)
	err := (destination{}).Sync(context.Background(), a.Deps(), makeSync(`,"variableType":"secret_text"`, provider.Options{}), provider.FlatPayload{"TEXT": {Value: "t"}})
	if err == nil || !strings.HasPrefix(err.Error(), "The following secrets already exist in the Cloudflare Pages environment as a different type: TEXT (text).") {
		t.Fatalf("err = %v", err)
	}
	if len(a.Calls(http.MethodPatch)) != 0 {
		t.Fatal("patched")
	}
}

func TestRemove_DeletesPayloadKeysOfSyncType(t *testing.T) {
	a := pages(t)
	if err := (destination{}).Remove(context.Background(), a.Deps(), makeSync("", provider.Options{}), provider.FlatPayload{"KEEP": {}, "TEXT": {}}); err != nil {
		t.Fatal(err)
	}
	if got := envVars(a); !reflect.DeepEqual(got, map[string]any{"KEEP": nil}) {
		t.Fatalf("env_vars %v", got)
	}
}
