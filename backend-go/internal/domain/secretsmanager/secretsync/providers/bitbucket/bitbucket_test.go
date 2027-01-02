package bitbucket

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/provider"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/providertest"
)

func makeSync(env string, opts provider.Options) *provider.Sync {
	cfg := `{"workspaceSlug":"ws","repositorySlug":"repo"` + env + `}`
	return &provider.Sync{Environment: "dev", DestinationConfig: json.RawMessage(cfg), Options: opts,
		Connection: provider.Connection{Credentials: json.RawMessage(`{"email":"a@b.c","apiToken":"tok"}`)}}
}

func listing(next string) func(c providertest.Call) providertest.Reply {
	return func(c providertest.Call) providertest.Reply {
		if c.Method == http.MethodGet {
			return providertest.Reply{Body: map[string]any{"values": []any{
				map[string]any{"uuid": "{u1}", "key": "KEEP"}, map[string]any{"uuid": "{u2}", "key": "STALE"},
			}, "next": next}}
		}
		return providertest.Reply{Body: map[string]any{}}
	}
}

func TestSync_UpsertsAndDeletesStalePipelineVariables(t *testing.T) {
	a := providertest.New(t, listing(""))
	err := (destination{}).Sync(context.Background(), a.Deps(), makeSync("", provider.Options{}), provider.FlatPayload{"KEEP": {Value: "v"}, "NEW": {Value: "n"}})
	if err != nil {
		t.Fatal(err)
	}
	base := "https://api.bitbucket.org/2.0/repositories/ws/repo/pipelines_config/variables/"
	if put := a.URLs(http.MethodPut); len(put) != 1 || put[0] != base+"%7Bu1%7D" {
		t.Fatalf("PUT %v", put)
	}
	if post := a.Calls(http.MethodPost); len(post) != 1 || post[0].URL != base || post[0].Body["secured"] != true {
		t.Fatalf("POST %v", post)
	}
	if del := a.URLs(http.MethodDelete); len(del) != 1 || del[0] != base+"%7Bu2%7D" {
		t.Fatalf("DELETE %v", del)
	}
	if got := a.Calls(http.MethodGet)[0].Header.Get("Authorization"); got != "Basic YUBiLmM6dG9r" {
		t.Fatalf("auth %q", got)
	}
}

func TestSync_DeploymentEnvironmentURL(t *testing.T) {
	a := providertest.New(t, listing(""))
	if err := (destination{}).Sync(context.Background(), a.Deps(), makeSync(`,"environmentId":"{env}"`, provider.Options{DisableSecretDeletion: true}), provider.FlatPayload{}); err != nil {
		t.Fatal(err)
	}
	if got := a.URLs(http.MethodGet)[0]; got != "https://api.bitbucket.org/2.0/repositories/ws/repo/deployments_config/environments/%7Benv%7D/variables/?pagelen=100" {
		t.Fatalf("GET %s", got)
	}
}

func TestSync_RefusesNextLinkOnAnotherHost(t *testing.T) {
	a := providertest.New(t, listing("https://evil.example.com/page2"))
	err := (destination{}).Sync(context.Background(), a.Deps(), makeSync("", provider.Options{}), provider.FlatPayload{})
	if err == nil || !strings.Contains(err.Error(), "Bitbucket returned an invalid link to the next page") {
		t.Fatalf("err = %v", err)
	}
	if n := len(a.Calls(http.MethodGet)); n != 1 {
		t.Fatalf("followed the link: %d GETs", n)
	}
}

func TestRemove_DeletesOnlyPayloadKeys(t *testing.T) {
	a := providertest.New(t, listing(""))
	if err := (destination{}).Remove(context.Background(), a.Deps(), makeSync("", provider.Options{}), provider.FlatPayload{"KEEP": {}}); err != nil {
		t.Fatal(err)
	}
	if del := a.URLs(http.MethodDelete); len(del) != 1 || !strings.HasSuffix(del[0], "%7Bu1%7D") {
		t.Fatalf("DELETE %v", del)
	}
}
