package circleci

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/provider"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/providertest"
)

func circle(t *testing.T, projectStatus int) *providertest.API {
	return providertest.New(t, func(c providertest.Call) providertest.Reply {
		switch {
		case strings.Contains(c.URL, "/v2/project/pid"):
			if projectStatus != 200 {
				return providertest.Reply{Status: projectStatus, Body: map[string]any{"message": "Not Found"}}
			}
			return providertest.Reply{Body: map[string]any{"slug": "gh/org/proj"}}
		case strings.HasSuffix(c.URL, "/v2/me/collaborations"):
			return providertest.Reply{Body: []any{map[string]any{"slug": "gh/first", "name": "first"}, map[string]any{"slug": "gh/mine", "name": "mine"}}}
		case c.Method == http.MethodGet && strings.Contains(c.URL, "/envvar"):
			if !strings.Contains(c.URL, "page-token") {
				return providertest.Reply{Body: map[string]any{"items": []any{map[string]any{"name": "KEEP"}}, "next_page_token": "p2"}}
			}
			return providertest.Reply{Body: map[string]any{"items": []any{map[string]any{"name": "STALE"}}}}
		}
		return providertest.Reply{Body: map[string]any{}}
	})
}

func makeSync(opts provider.Options) *provider.Sync {
	return &provider.Sync{Environment: "dev", DestinationConfig: json.RawMessage(`{"orgName":"mine","projectName":"proj","projectId":"pid"}`), Options: opts,
		Connection: provider.Connection{Credentials: json.RawMessage(`{"apiToken":"tok"}`)}}
}

func TestSync_SkipsEmptyValuesAndDeletesStale(t *testing.T) {
	a := circle(t, 200)
	if err := (destination{}).Sync(context.Background(), a.Deps(), makeSync(provider.Options{}), provider.FlatPayload{"KEEP": {Value: "v"}, "EMPTY": {Value: ""}}); err != nil {
		t.Fatal(err)
	}
	if post := a.Calls(http.MethodPost); len(post) != 1 || post[0].URL != "https://circleci.com/api/v2/project/gh/org/proj/envvar" || post[0].Body["name"] != "KEEP" {
		t.Fatalf("POST %v", a.URLs(http.MethodPost))
	}
	if del := a.URLs(http.MethodDelete); len(del) != 1 || !strings.HasSuffix(del[0], "/envvar/STALE") {
		t.Fatalf("DELETE %v", del)
	}
}

func TestSync_FallsBackToNamedOrgWhenProjectIDUnknown(t *testing.T) {
	a := circle(t, 404)
	if err := (destination{}).Sync(context.Background(), a.Deps(), makeSync(provider.Options{DisableSecretDeletion: true}), provider.FlatPayload{"KEEP": {Value: "v"}}); err != nil {
		t.Fatal(err)
	}
	if post := a.URLs(http.MethodPost); len(post) != 1 || post[0] != "https://circleci.com/api/v2/project/gh/mine/proj/envvar" {
		t.Fatalf("POST %v", post)
	}
}

func TestSync_OtherProjectLookupErrorIsBadRequest(t *testing.T) {
	a := providertest.New(t, func(c providertest.Call) providertest.Reply {
		return providertest.Reply{Status: 500, Body: map[string]any{"message": "boom"}}
	})
	err := (destination{}).Sync(context.Background(), a.Deps(), makeSync(provider.Options{}), provider.FlatPayload{})
	if err == nil || err.Error() != "Failed to get CircleCI project by project ID" {
		t.Fatalf("err = %v", err)
	}
}
