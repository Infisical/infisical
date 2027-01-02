package railway

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/provider"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/providertest"
)

func makeSync(t *testing.T, serviceID string, opts provider.Options) *provider.Sync {
	raw := `{"projectId":"p","projectName":"P","environmentId":"e","environmentName":"E"` + serviceID + `}`
	cfg, err := parseConfig(json.RawMessage(raw))
	if err != nil {
		t.Fatal(err)
	}
	return &provider.Sync{Environment: "dev", DestinationConfig: cfg, Options: opts,
		Connection: provider.Connection{Method: "project-token", Credentials: json.RawMessage(`{"apiToken":"tok"}`)}}
}

type railway struct {
	vars        map[string]any
	deployments []map[string]any
	fail        string
}

func (r railway) api(t *testing.T) *providertest.API {
	return providertest.New(t, func(c providertest.Call) providertest.Reply {
		query, _ := c.Body["query"].(string)
		if r.fail != "" && strings.Contains(query, r.fail) {
			return providertest.Reply{Body: map[string]any{"errors": []any{map[string]any{"message": "Not Authorized"}}}}
		}
		switch {
		case strings.HasPrefix(query, "query variables"):
			return providertest.Reply{Body: map[string]any{"data": map[string]any{"variables": r.vars}}}
		case strings.HasPrefix(query, "query deployments"):
			edges := []any{}
			for _, d := range r.deployments {
				edges = append(edges, map[string]any{"node": d})
			}
			return providertest.Reply{Body: map[string]any{"data": map[string]any{"deployments": map[string]any{"edges": edges}}}}
		case strings.Contains(query, "variableCollectionUpsert"):
			return providertest.Reply{Body: map[string]any{"data": map[string]any{"variableCollectionUpsert": true}}}
		}
		return providertest.Reply{Body: map[string]any{"data": map[string]any{}}}
	})
}

func operations(a *providertest.API) []string {
	var out []string
	for _, c := range a.Calls("") {
		q, _ := c.Body["query"].(string)
		name := strings.Fields(q)[1]
		if input, ok := c.Body["variables"].(map[string]any)["input"].(map[string]any); ok && input["name"] != nil {
			name += ":" + input["name"].(string)
		}
		if id, ok := c.Body["variables"].(map[string]any)["deploymentId"].(string); ok {
			name += ":" + id
		}
		out = append(out, name)
	}
	return out
}

func TestSyncUpsertsDeletesDriftAndRedeploys(t *testing.T) {
	a := railway{
		vars:        map[string]any{"KEEP": "1", "STALE": "x", "SEALED": nil, "RAILWAY_PUBLIC_DOMAIN": "d"},
		deployments: []map[string]any{{"id": "d1", "status": "BUILDING"}, {"id": "d2", "status": "SUCCESS"}},
	}.api(t)
	if err := (destination{}).Sync(context.Background(), a.Deps(), makeSync(t, `,"serviceId":"svc"`, provider.Options{}), provider.FlatPayload{"KEEP": {Value: "1"}}); err != nil {
		t.Fatal(err)
	}
	want := []string{"variableCollectionUpsert(input:", "variables($projectId:", "variableDelete($input:", "deployments($input:", "deploymentRedeploy($deploymentId:"}
	got := operations(a)
	if len(got) != len(want) {
		t.Fatalf("operations %v", got)
	}
	upsert := a.Calls("")[0].Body["variables"].(map[string]any)["input"].(map[string]any)
	if upsert["replace"] != false || upsert["skipDeploys"] != true || upsert["serviceId"] != "svc" {
		t.Fatalf("upsert input %v", upsert)
	}
	if !strings.HasSuffix(got[2], ":STALE") || !strings.HasSuffix(got[4], ":d2") {
		t.Fatalf("operations %v", got)
	}
	if h := a.Calls("")[0].Header.Get("Project-Access-Token"); h != "tok" {
		t.Fatalf("auth header %q", h)
	}
}

func TestSyncWithoutServiceSkipsRedeployAndDeletionWhenDisabled(t *testing.T) {
	a := railway{vars: map[string]any{"STALE": "x"}}.api(t)
	if err := (destination{}).Sync(context.Background(), a.Deps(), makeSync(t, "", provider.Options{DisableSecretDeletion: true}), provider.FlatPayload{"A": {Value: "1"}}); err != nil {
		t.Fatal(err)
	}
	if got := operations(a); len(got) != 1 {
		t.Fatalf("operations %v", got)
	}
}

func TestSyncWrapsGraphQLErrors(t *testing.T) {
	a := railway{fail: "variableCollectionUpsert"}.api(t)
	err := destination{}.Sync(context.Background(), a.Deps(), makeSync(t, "", provider.Options{}), provider.FlatPayload{})
	var e *provider.Error
	if !errors.As(err, &e) || e.Message != "Failed to sync secrets to Railway" || e.Err.Error() != "Not Authorized" {
		t.Fatalf("got %v", err)
	}
}

func TestGetSkipsSystemSealedAndOutOfSchema(t *testing.T) {
	a := railway{vars: map[string]any{"APP_A": "1", "OTHER": "2", "APP_SEALED": nil, "RAILWAY_X": "3"}}.api(t)
	got, err := destination{}.Get(context.Background(), a.Deps(), makeSync(t, "", provider.Options{KeySchema: "APP_{{secretKey}}"}))
	if err != nil || !reflect.DeepEqual(got, provider.SecretMap{"APP_A": {Value: "1"}}) {
		t.Fatalf("got %v %v", got, err)
	}
}

func TestRemoveSkipsSealed(t *testing.T) {
	a := railway{vars: map[string]any{"A": "1", "SEALED": nil, "OTHER": "2"}}.api(t)
	if err := (destination{}).Remove(context.Background(), a.Deps(), makeSync(t, "", provider.Options{}), provider.FlatPayload{"A": {}, "SEALED": {}}); err != nil {
		t.Fatal(err)
	}
	if got := operations(a); len(got) != 2 || !strings.HasSuffix(got[1], ":A") {
		t.Fatalf("operations %v", got)
	}
}

func TestParseConfig(t *testing.T) {
	for _, raw := range []string{`{"projectId":" ","projectName":"","environmentId":"e","environmentName":""}`, `{"projectId":"p","projectName":""}`} {
		if _, err := parseConfig(json.RawMessage(raw)); err == nil {
			t.Errorf("accepted %s", raw)
		}
	}
}
