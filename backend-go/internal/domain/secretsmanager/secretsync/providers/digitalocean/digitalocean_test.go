package digitalocean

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

func doAPI(t *testing.T, deploying bool) *providertest.API {
	return providertest.New(t, func(c providertest.Call) providertest.Reply {
		if c.Method == http.MethodGet {
			a := map[string]any{"spec": map[string]any{"name": "web", "region": "nyc", "envs": []any{
				map[string]any{"key": "KEEP", "value": "old", "type": "SECRET"},
				map[string]any{"key": "STALE", "value": "s", "type": "GENERAL"},
			}}}
			if deploying {
				a["pending_deployment"] = map[string]any{"id": "d"}
			}
			return providertest.Reply{Body: map[string]any{"app": a}}
		}
		return providertest.Reply{Body: map[string]any{}}
	})
}

func makeSync(opts provider.Options) *provider.Sync {
	return &provider.Sync{Environment: "dev", DestinationConfig: json.RawMessage(`{"appId":"a1"}`), Options: opts,
		Connection: provider.Connection{Credentials: json.RawMessage(`{"apiToken":"tok"}`)}}
}

func envKeys(c providertest.Call) []string {
	var keys []string
	for _, e := range c.Body["spec"].(map[string]any)["envs"].([]any) {
		keys = append(keys, e.(map[string]any)["key"].(string))
	}
	return keys
}

func TestSync_RewritesSpecEnvsKeepingOtherSpecFields(t *testing.T) {
	a := doAPI(t, false)
	if err := (destination{}).Sync(context.Background(), a.Deps(), makeSync(provider.Options{}), provider.FlatPayload{"KEEP": {Value: "new"}, "NEW": {Value: "n"}}); err != nil {
		t.Fatal(err)
	}
	put := a.Calls(http.MethodPut)
	if len(put) != 1 || put[0].URL != "https://api.digitalocean.com/v2/apps/a1" || put[0].Body["spec"].(map[string]any)["region"] != "nyc" {
		t.Fatalf("PUT %v", put)
	}
	if got := envKeys(put[0]); !reflect.DeepEqual(got, []string{"KEEP", "NEW"}) {
		t.Fatalf("envs %v", got)
	}
}

func TestSync_DeletionDisabledKeepsUnmanagedEnvs(t *testing.T) {
	a := doAPI(t, false)
	if err := (destination{}).Sync(context.Background(), a.Deps(), makeSync(provider.Options{DisableSecretDeletion: true}), provider.FlatPayload{}); err != nil {
		t.Fatal(err)
	}
	if got := envKeys(a.Calls(http.MethodPut)[0]); !reflect.DeepEqual(got, []string{"KEEP", "STALE"}) {
		t.Fatalf("envs %v", got)
	}
}

func TestSync_RejectsInvalidKeysBeforeCallingDigitalOcean(t *testing.T) {
	a := doAPI(t, false)
	err := (destination{}).Sync(context.Background(), a.Deps(), makeSync(provider.Options{}), provider.FlatPayload{"BAD-KEY": {}, "1X": {}})
	if err == nil || !strings.HasPrefix(err.Error(), "2 secret keys are not a valid DigitalOcean environment variable name: 1X, BAD-KEY.") {
		t.Fatalf("err = %v", err)
	}
	if len(a.Calls("")) != 0 {
		t.Fatal("called DigitalOcean")
	}
}

func TestSync_RefusesWhileDeploying(t *testing.T) {
	a := doAPI(t, true)
	err := (destination{}).Sync(context.Background(), a.Deps(), makeSync(provider.Options{}), provider.FlatPayload{})
	if err == nil || err.Error() != "A deployment is in progress for DigitalOcean app 'web'. Wait for the deployment to finish, then sync again." {
		t.Fatalf("err = %v", err)
	}
	if len(a.Calls(http.MethodPut)) != 0 {
		t.Fatal("updated the app")
	}
}

func TestRemove_DropsOnlyPayloadKeys(t *testing.T) {
	a := doAPI(t, false)
	if err := (destination{}).Remove(context.Background(), a.Deps(), makeSync(provider.Options{}), provider.FlatPayload{"KEEP": {}}); err != nil {
		t.Fatal(err)
	}
	if got := envKeys(a.Calls(http.MethodPut)[0]); !reflect.DeepEqual(got, []string{"STALE"}) {
		t.Fatalf("envs %v", got)
	}
}
