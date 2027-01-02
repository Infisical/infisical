package vercel

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/provider"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/providertest"
)

func init() {
	sleep = func(context.Context, time.Duration) error { return nil }
}

const projectProd = `{"scope":"project","app":"prj","appName":"App","env":"production","teamId":"team_1"}`

func makeSync(t *testing.T, raw string, opts provider.Options) *provider.Sync {
	t.Helper()
	cfg, err := parseConfig(json.RawMessage(raw))
	if err != nil {
		t.Fatal(err)
	}
	return &provider.Sync{Environment: "dev", DestinationConfig: cfg, Options: opts,
		Connection: provider.Connection{Method: "api-token", Credentials: json.RawMessage(`{"apiToken":"tok"}`)}}
}

func payloadOf(keys ...string) provider.FlatPayload {
	p := provider.FlatPayload{}
	for _, k := range keys {
		p[k] = provider.SecretEntry{Value: k + "-value"}
	}
	return p
}

func record(key string, extra map[string]any) map[string]any {
	r := map[string]any{"id": "id-" + key, "key": key, "value": "ciphertext", "type": "encrypted", "target": []string{"production"}}
	for k, v := range extra {
		r[k] = v
	}
	return r
}

// vercel answers list calls with envs and every write with reply.
func vercel(t *testing.T, envs []map[string]any, reply func(c providertest.Call) providertest.Reply) *providertest.API {
	return providertest.New(t, func(c providertest.Call) providertest.Reply {
		if c.Method == http.MethodGet && strings.Contains(c.URL, "/v9/projects/prj/env?") {
			return providertest.Reply{Body: map[string]any{"envs": envs}}
		}
		if reply != nil {
			return reply(c)
		}
		return providertest.Reply{Body: map[string]any{"failed": []any{}}}
	})
}

func syncErr(t *testing.T, err error) *provider.Error {
	t.Helper()
	var e *provider.Error
	if !errors.As(err, &e) {
		t.Fatalf("want *provider.Error, got %v", err)
	}
	return e
}

func TestRetriesRateLimitsAndRecovers(t *testing.T) {
	n := 0
	a := providertest.New(t, func(providertest.Call) providertest.Reply {
		n++
		if n == 1 {
			return providertest.Reply{Status: http.StatusTooManyRequests, Header: http.Header{"Retry-After": {"1"}}}
		}
		return providertest.Reply{Body: map[string]any{"envs": []any{}}}
	})
	got, err := destination{}.Get(context.Background(), a.Deps(), makeSync(t, projectProd, provider.Options{}))
	if err != nil || len(got) != 0 || n != 2 {
		t.Fatalf("got %v %v after %d calls", got, err, n)
	}
}

func TestRateLimitDelayIsClamped(t *testing.T) {
	for retryAfter, want := range map[string]time.Duration{"1": minRateLimitDelay, "600": maxRateLimitDelay, "": maxRateLimitDelay, "10": 10 * time.Second} {
		if got := rateLimitDelay(http.Header{"Retry-After": {retryAfter}}); got < want || got > want+want/2 {
			t.Errorf("Retry-After %q: %v", retryAfter, got)
		}
	}
}

func TestRetriesOngoingUpdate(t *testing.T) {
	posts := 0
	a := vercel(t, nil, func(providertest.Call) providertest.Reply {
		posts++
		if posts == 1 {
			return providertest.Reply{Status: http.StatusBadRequest, Body: map[string]any{"error": map[string]any{"code": "envs_ongoing_update"}}}
		}
		return providertest.Reply{Body: map[string]any{"failed": []any{}}}
	})
	if err := (destination{}).Sync(context.Background(), a.Deps(), makeSync(t, projectProd, provider.Options{}), payloadOf("A")); err != nil || posts != 2 {
		t.Fatalf("err %v posts %d", err, posts)
	}
}

func TestCreateFailureRetriesOnlyWhenVercelCanRecover(t *testing.T) {
	for code, permanent := range map[string]bool{"BAD_REQUEST": true, "env_key_invalid_characters": true, "envs_size_too_large": true, "some_other_error": false} {
		a := vercel(t, nil, func(providertest.Call) providertest.Reply {
			return providertest.Reply{Status: http.StatusBadRequest, Body: map[string]any{"error": map[string]any{"code": code, "message": "Vercel rejected the request"}}}
		})
		e := syncErr(t, destination{}.Sync(context.Background(), a.Deps(), makeSync(t, projectProd, provider.Options{}), payloadOf("API_KEY")))
		wantMsg := ""
		if permanent {
			wantMsg = "Vercel rejected the request"
		}
		if e.Permanent != permanent || e.SecretKey != "API_KEY" || e.Message != wantMsg {
			t.Errorf("%s: %+v", code, e)
		}
	}
}

func TestReadWithListedCodeStopsRetrying(t *testing.T) {
	n := 0
	a := providertest.New(t, func(providertest.Call) providertest.Reply {
		n++
		return providertest.Reply{Status: http.StatusBadRequest, Body: map[string]any{"error": map[string]any{"code": "bad_request"}}}
	})
	_, err := destination{}.Get(context.Background(), a.Deps(), makeSync(t, projectProd, provider.Options{}))
	if e := syncErr(t, err); !e.Permanent || n != 1 {
		t.Fatalf("%+v after %d calls", e, n)
	}
}

func TestRefusesInvalidNamesBeforeWriting(t *testing.T) {
	a := vercel(t, nil, nil)
	e := syncErr(t, destination{}.Sync(context.Background(), a.Deps(), makeSync(t, projectProd, provider.Options{}), payloadOf("OK", "1BAD", "ALSO-BAD")))
	want := nameRule + ` Rename the secrets that failed this check: "1BAD", "ALSO-BAD".`
	if e.Message != want || !e.Permanent || e.SecretKey != "1BAD" || len(a.Calls(http.MethodGet)) != 0 {
		t.Fatalf("%+v", e)
	}
}

func TestUpsertsInBatchesOf100WithoutReadingValues(t *testing.T) {
	a := vercel(t, nil, nil)
	var keys []string
	for i := 0; i < 150; i++ {
		keys = append(keys, fmt.Sprintf("K%03d", i))
	}
	if err := (destination{}).Sync(context.Background(), a.Deps(), makeSync(t, projectProd, provider.Options{}), payloadOf(keys...)); err != nil {
		t.Fatal(err)
	}
	posts := a.Calls(http.MethodPost)
	if len(posts) != 2 || !strings.Contains(posts[0].URL, "/v10/projects/prj/env?") || !strings.Contains(posts[0].URL, "upsert=true") {
		t.Fatalf("POSTs %d", len(posts))
	}
	var first []upsertItem
	_ = json.Unmarshal([]byte(posts[0].Raw), &first)
	if len(first) != 100 || first[0].Type != "encrypted" || !reflect.DeepEqual(first[0].Target, []string{"production"}) {
		t.Fatalf("first batch %+v", first[0])
	}
	if len(a.Calls(http.MethodGet)) != 1 {
		t.Fatal("sync must not decrypt records it only upserts")
	}
}

func TestKeepsOwnedCommentAndTypeAndSendsCustomEnvironmentScope(t *testing.T) {
	envs := []map[string]any{record("A", map[string]any{"type": "plain", "comment": "note", "target": []string{}, "customEnvironmentIds": []string{"env_custom"}})}
	a := vercel(t, nil, nil)
	a.Handle = func(c providertest.Call) providertest.Reply {
		if c.Method == http.MethodGet {
			return providertest.Reply{Body: map[string]any{"envs": envs}}
		}
		return providertest.Reply{Body: map[string]any{}}
	}
	s := makeSync(t, `{"scope":"project","app":"prj","appName":"App","env":"env_custom","teamId":"team_1"}`, provider.Options{})
	if err := (destination{}).Sync(context.Background(), a.Deps(), s, payloadOf("A")); err != nil {
		t.Fatal(err)
	}
	var items []upsertItem
	_ = json.Unmarshal([]byte(a.Calls(http.MethodPost)[0].Raw), &items)
	want := upsertItem{Key: "A", Value: "A-value", Type: "plain", Comment: "note", Target: []string{}, CustomEnvironmentIDs: []string{"env_custom"}}
	if !reflect.DeepEqual(items, []upsertItem{want}) {
		t.Fatalf("items %+v", items)
	}
}

func TestReportsPerItemFailuresAfterTheBatch(t *testing.T) {
	a := vercel(t, nil, func(providertest.Call) providertest.Reply {
		return providertest.Reply{Body: map[string]any{"failed": []any{
			map[string]any{"error": map[string]any{"code": "env_key_invalid_characters", "message": "Invalid name", "envVarKey": "BAD_1"}},
			map[string]any{"error": map[string]any{"code": "env_key_invalid_characters", "message": "Invalid name", "envVarKey": "BAD_2"}},
		}}}
	})
	e := syncErr(t, destination{}.Sync(context.Background(), a.Deps(), makeSync(t, projectProd, provider.Options{}), payloadOf("OK", "BAD_1", "BAD_2")))
	if e.SecretKey != "BAD_1" || !e.Permanent || e.Message != "Invalid name (1 more failed)" || len(a.Calls(http.MethodDelete)) != 0 {
		t.Fatalf("%+v", e)
	}
}

func TestRefusedBatchListingFailuresRetriesWhenOneCanRecover(t *testing.T) {
	a := vercel(t, nil, func(providertest.Call) providertest.Reply {
		return providertest.Reply{Status: http.StatusBadRequest, Body: map[string]any{
			"error": map[string]any{"code": "bad_request"},
			"failed": []any{
				map[string]any{"error": map[string]any{"code": "bad_request", "message": "Branch not found", "envVarKey": "A"}},
				map[string]any{"error": map[string]any{"code": "something_transient", "message": "Try again", "envVarKey": "B"}},
			},
		}}
	})
	e := syncErr(t, destination{}.Sync(context.Background(), a.Deps(), makeSync(t, projectProd, provider.Options{}), payloadOf("A", "B")))
	if e.SecretKey != "A" || e.Permanent || e.Message != "Branch not found (1 more failed)" {
		t.Fatalf("%+v", e)
	}
}

func TestDeletesOnlyOwnedStaleRecordsInOneBatch(t *testing.T) {
	envs := []map[string]any{record("KEEP", nil), record("STALE_1", nil), record("STALE_2", nil),
		record("MERGED", map[string]any{"target": []string{"production", "preview"}})}
	a := vercel(t, envs, nil)
	if err := (destination{}).Sync(context.Background(), a.Deps(), makeSync(t, projectProd, provider.Options{}), payloadOf("KEEP")); err != nil {
		t.Fatal(err)
	}
	dels := a.Calls(http.MethodDelete)
	if len(dels) != 1 || !strings.Contains(dels[0].URL, "/v1/projects/prj/env?") || dels[0].Raw != `{"ids":["id-STALE_1","id-STALE_2"]}` {
		t.Fatalf("DELETEs %+v", dels)
	}
}

func TestDeleteOfGoneRecordsIsDone(t *testing.T) {
	a := vercel(t, []map[string]any{record("STALE", nil)}, func(providertest.Call) providertest.Reply {
		return providertest.Reply{Status: http.StatusNotFound, Body: map[string]any{"error": map[string]any{"code": "not_found"}}}
	})
	if err := (destination{}).Sync(context.Background(), a.Deps(), makeSync(t, projectProd, provider.Options{}), payloadOf()); err != nil {
		t.Fatal(err)
	}
}

func TestIntegrationRecords(t *testing.T) {
	fromIntegration := func(key string, extra map[string]any) map[string]any {
		if extra == nil {
			extra = map[string]any{}
		}
		extra["configurationId"] = "icfg_old"
		return record(key, extra)
	}
	serve := func(envs []map[string]any, values map[string]string) *providertest.API {
		return providertest.New(t, func(c providertest.Call) providertest.Reply {
			if c.Method == http.MethodGet && strings.Contains(c.URL, "/env?") {
				return providertest.Reply{Body: map[string]any{"envs": envs}}
			}
			if c.Method == http.MethodGet {
				for _, e := range envs {
					if strings.Contains(c.URL, "/env/"+e["id"].(string)+"?") {
						return providertest.Reply{Body: map[string]any{"id": e["id"], "key": e["key"], "type": e["type"], "value": values[e["key"].(string)]}}
					}
				}
			}
			return providertest.Reply{Body: map[string]any{"failed": []any{}}}
		})
	}

	t.Run("updates by id only when the value changed and upserts the rest", func(t *testing.T) {
		a := serve([]map[string]any{fromIntegration("SAME", nil), fromIntegration("CHANGED", nil)}, map[string]string{"SAME": "SAME-value", "CHANGED": "old"})
		if err := (destination{}).Sync(context.Background(), a.Deps(), makeSync(t, projectProd, provider.Options{}), payloadOf("SAME", "CHANGED", "NEW")); err != nil {
			t.Fatal(err)
		}
		patches := a.Calls(http.MethodPatch)
		if len(patches) != 1 || !strings.Contains(patches[0].URL, "/v9/projects/prj/env/id-CHANGED?") || patches[0].Body["value"] != "CHANGED-value" || patches[0].Body["key"] != "CHANGED" {
			t.Fatalf("PATCHes %+v", patches)
		}
		if posts := a.Calls(http.MethodPost); len(posts) != 1 || !strings.Contains(posts[0].Raw, `"key":"NEW"`) || strings.Contains(posts[0].Raw, "CHANGED") {
			t.Fatalf("POSTs %+v", posts)
		}
	})

	t.Run("always writes a sensitive one without its key", func(t *testing.T) {
		a := serve([]map[string]any{fromIntegration("S", map[string]any{"type": "sensitive"})}, nil)
		s := makeSync(t, `{"scope":"project","app":"prj","appName":"App","env":"production","teamId":"team_1","sensitive":true}`, provider.Options{})
		if err := (destination{}).Sync(context.Background(), a.Deps(), s, payloadOf("S")); err != nil {
			t.Fatal(err)
		}
		patches := a.Calls(http.MethodPatch)
		if len(patches) != 1 || patches[0].Body["value"] != "S-value" || patches[0].Body["key"] != nil {
			t.Fatalf("PATCHes %+v", patches)
		}
	})

	t.Run("replaces one that has to become sensitive", func(t *testing.T) {
		a := serve([]map[string]any{fromIntegration("S", nil)}, nil)
		s := makeSync(t, `{"scope":"project","app":"prj","appName":"App","env":"production","teamId":"team_1","sensitive":true}`, provider.Options{})
		if err := (destination{}).Sync(context.Background(), a.Deps(), s, payloadOf("S")); err != nil {
			t.Fatal(err)
		}
		if dels := a.Calls(http.MethodDelete); len(dels) != 1 || dels[0].Raw != `{"ids":["id-S"]}` {
			t.Fatalf("DELETEs %+v", dels)
		}
		if posts := a.Calls(http.MethodPost); len(posts) != 1 || !strings.Contains(posts[0].Raw, `"type":"sensitive"`) {
			t.Fatalf("POSTs %+v", posts)
		}
	})

	t.Run("detaches this environment from one that covers others", func(t *testing.T) {
		a := serve([]map[string]any{fromIntegration("M", map[string]any{"target": []string{"production", "preview"}})}, nil)
		if err := (destination{}).Sync(context.Background(), a.Deps(), makeSync(t, projectProd, provider.Options{}), payloadOf("M")); err != nil {
			t.Fatal(err)
		}
		patches := a.Calls(http.MethodPatch)
		if len(patches) != 1 || !reflect.DeepEqual(patches[0].Body["target"], []any{"preview"}) || patches[0].Body["value"] != nil {
			t.Fatalf("PATCHes %+v", patches)
		}
		if len(a.Calls(http.MethodDelete)) != 0 || len(a.Calls(http.MethodPost)) != 1 {
			t.Fatal("detached record must be upserted, not deleted")
		}
	})

	t.Run("names the key of a failed update", func(t *testing.T) {
		a := serve([]map[string]any{fromIntegration("CHANGED", nil)}, map[string]string{"CHANGED": "old"})
		a.Handle = func(c providertest.Call) providertest.Reply {
			switch {
			case c.Method == http.MethodGet && strings.Contains(c.URL, "/env?"):
				return providertest.Reply{Body: map[string]any{"envs": []any{fromIntegration("CHANGED", nil)}}}
			case c.Method == http.MethodPatch:
				return providertest.Reply{Status: http.StatusInternalServerError}
			}
			return providertest.Reply{Body: map[string]any{"value": "old"}}
		}
		e := syncErr(t, destination{}.Sync(context.Background(), a.Deps(), makeSync(t, projectProd, provider.Options{}), payloadOf("CHANGED")))
		if e.SecretKey != "CHANGED" || e.Permanent {
			t.Fatalf("%+v", e)
		}
	})
}

func TestRemoveDeletesWithoutReadingValues(t *testing.T) {
	a := vercel(t, []map[string]any{record("A", nil), record("B", nil)}, nil)
	if err := (destination{}).Remove(context.Background(), a.Deps(), makeSync(t, projectProd, provider.Options{}), payloadOf("A")); err != nil {
		t.Fatal(err)
	}
	if dels := a.Calls(http.MethodDelete); len(dels) != 1 || dels[0].Raw != `{"ids":["id-A"]}` || len(a.Calls(http.MethodGet)) != 1 {
		t.Fatalf("DELETEs %+v", dels)
	}
}

const teamProd = `{"scope":"team","teamId":"team_1","targetEnvironments":["production"]}`

func shared(id, key string, extra map[string]any) map[string]any {
	v := map[string]any{"id": id, "key": key, "type": "encrypted", "target": []string{"production"}}
	for k, val := range extra {
		v[k] = val
	}
	return v
}

func TestTeamListReadsEveryVariableSharingAPageBoundary(t *testing.T) {
	a := providertest.New(t, func(c providertest.Call) providertest.Reply {
		switch {
		case !strings.Contains(c.URL, "until="):
			return providertest.Reply{Body: map[string]any{"data": []any{shared("a", "A", map[string]any{"createdAt": 30}), shared("b", "B", map[string]any{"createdAt": 20})}, "pagination": map[string]any{"next": 20}}}
		case strings.Contains(c.URL, "exclude_ids=b&"):
			return providertest.Reply{Body: map[string]any{"data": []any{shared("c", "C", map[string]any{"createdAt": 20})}, "pagination": map[string]any{"next": 20}}}
		case strings.Contains(c.URL, "exclude_ids=b%2Cc&"):
			return providertest.Reply{Body: map[string]any{"data": []any{shared("d", "D", map[string]any{"createdAt": 10})}, "pagination": map[string]any{"next": nil}}}
		}
		t.Errorf("unexpected %s", c.URL)
		return providertest.Reply{Status: http.StatusBadRequest}
	})
	tm := &team{c: &client{http: a.Deps().HTTPClient}, cfg: teamConfig{TeamID: "team_1"}}
	vars, err := tm.list(context.Background())
	if err != nil || len(vars) != 4 {
		t.Fatalf("got %d %v", len(vars), err)
	}
	if u := a.URLs(http.MethodGet)[1]; !strings.Contains(u, "until=21") {
		t.Fatalf("second page %s", u)
	}
}

func teamAPI(t *testing.T, vars []map[string]any) *providertest.API {
	return providertest.New(t, func(c providertest.Call) providertest.Reply {
		if c.Method == http.MethodGet {
			return providertest.Reply{Body: map[string]any{"data": vars, "pagination": map[string]any{"next": nil}}}
		}
		return providertest.Reply{Body: map[string]any{"failed": []any{}}}
	})
}

func TestTeamTurnsSensitiveOnWithAnUpdate(t *testing.T) {
	a := teamAPI(t, []map[string]any{shared("id-A", "A", nil)})
	s := makeSync(t, `{"scope":"team","teamId":"team_1","targetEnvironments":["production"],"sensitive":true}`, provider.Options{})
	if err := (destination{}).Sync(context.Background(), a.Deps(), s, payloadOf("A")); err != nil {
		t.Fatal(err)
	}
	patches := a.Calls(http.MethodPatch)
	body := patches[0].Body["updates"].(map[string]any)["id-A"].(map[string]any)
	if len(patches) != 1 || body["type"] != "sensitive" || body["value"] != "A-value" || len(a.Calls(http.MethodDelete)) != 0 {
		t.Fatalf("PATCH %+v", body)
	}
}

func TestTeamTurnsSensitiveOffByRecreating(t *testing.T) {
	a := teamAPI(t, []map[string]any{shared("id-A", "A", map[string]any{"type": "sensitive"})})
	if err := (destination{}).Sync(context.Background(), a.Deps(), makeSync(t, teamProd, provider.Options{}), payloadOf("A")); err != nil {
		t.Fatal(err)
	}
	if dels := a.Calls(http.MethodDelete); len(dels) != 1 || dels[0].Raw != `{"ids":["id-A"]}` {
		t.Fatalf("DELETEs %+v", dels)
	}
	posts := a.Calls(http.MethodPost)
	if len(posts) != 1 || posts[0].Body["type"] != "encrypted" || !reflect.DeepEqual(posts[0].Body["target"], []any{"production"}) {
		t.Fatalf("POSTs %+v", posts)
	}
}

func TestTeamBatchesUpdatesBy50AndCreatesBy100(t *testing.T) {
	var vars []map[string]any
	var keys []string
	for i := 0; i < 60; i++ {
		key := fmt.Sprintf("OLD%03d", i)
		vars = append(vars, shared("id-"+key, key, nil))
		keys = append(keys, key)
	}
	for i := 0; i < 150; i++ {
		keys = append(keys, fmt.Sprintf("NEW%03d", i))
	}
	a := teamAPI(t, vars)
	if err := (destination{}).Sync(context.Background(), a.Deps(), makeSync(t, teamProd, provider.Options{}), payloadOf(keys...)); err != nil {
		t.Fatal(err)
	}
	if len(a.Calls(http.MethodPatch)) != 2 || len(a.Calls(http.MethodPost)) != 2 {
		t.Fatalf("PATCH %d POST %d", len(a.Calls(http.MethodPatch)), len(a.Calls(http.MethodPost)))
	}
}

func TestTeamNamesTheKeyOfAFailedUpdateFromItsID(t *testing.T) {
	a := providertest.New(t, func(c providertest.Call) providertest.Reply {
		if c.Method == http.MethodGet {
			return providertest.Reply{Body: map[string]any{"data": []any{shared("id-A", "A", nil)}}}
		}
		return providertest.Reply{Body: map[string]any{"failed": []any{map[string]any{"id": "id-A", "error": map[string]any{"message": "nope"}}}}}
	})
	e := syncErr(t, destination{}.Sync(context.Background(), a.Deps(), makeSync(t, teamProd, provider.Options{}), payloadOf("A")))
	if e.SecretKey != "A" || e.Message != "Failed to update shared env var: nope" || !e.Permanent {
		t.Fatalf("%+v", e)
	}
}

func TestTeamDeletesOnlyOwnedStaleAndIgnoresGoneIDs(t *testing.T) {
	a := providertest.New(t, func(c providertest.Call) providertest.Reply {
		if c.Method == http.MethodGet {
			return providertest.Reply{Body: map[string]any{"data": []any{
				shared("id-S", "S", nil), shared("id-O", "O", map[string]any{"target": []string{"preview"}}),
			}}}
		}
		return providertest.Reply{Body: map[string]any{"failed": []any{map[string]any{"id": "id-S", "error": map[string]any{"code": "id_not_found"}}}}}
	})
	if err := (destination{}).Sync(context.Background(), a.Deps(), makeSync(t, teamProd, provider.Options{}), payloadOf()); err != nil {
		t.Fatal(err)
	}
	if dels := a.Calls(http.MethodDelete); len(dels) != 1 || dels[0].Raw != `{"ids":["id-S"]}` {
		t.Fatalf("DELETEs %+v", dels)
	}
}

func TestParseConfig(t *testing.T) {
	for raw, msg := range map[string]string{
		`{"scope":"project","app":"p","appName":"a","env":"development","teamId":"t","sensitive":true}`: sensitiveDevelopmentMessage,
		`{"scope":"team","teamId":"t"}`:                                              "At least one target environment or applyToAllCustomEnvironments must be set.",
		`{"scope":"team","teamId":"t","targetEnvironments":["staging"]}`:             "",
		`{"scope":"project","app":"","appName":"a","env":"production","teamId":"t"}`: "App ID is required",
	} {
		_, err := parseConfig(json.RawMessage(raw))
		if err == nil || (msg != "" && !strings.Contains(fmt.Sprintf("%+v", err), msg)) {
			t.Errorf("%s: %v", raw, err)
		}
	}
	cfg, err := parseConfig(json.RawMessage(`{"scope":"team","teamId":"t","applyToAllCustomEnvironments":true}`))
	if err != nil || string(cfg) != `{"scope":"team","teamId":"t","targetEnvironments":[],"applyToAllCustomEnvironments":true,"sensitive":false}` {
		t.Fatalf("%s %v", cfg, err)
	}
}

func TestRefusesAnUnknownScopeWithoutRetrying(t *testing.T) {
	a := providertest.New(t, func(c providertest.Call) providertest.Reply {
		t.Errorf("unexpected %s", c.URL)
		return providertest.Reply{}
	})
	s := &provider.Sync{Environment: "dev", DestinationConfig: json.RawMessage(`{"scope":"organization","teamId":"team_1"}`),
		Connection: provider.Connection{Method: "api-token", Credentials: json.RawMessage(`{"apiToken":"tok"}`)}}
	err := destination{}.Sync(context.Background(), a.Deps(), s, payloadOf("A"))
	if e := syncErr(t, err); !e.Permanent || e.Message != "Invalid scope for Vercel secret sync" {
		t.Fatalf("got %+v", e)
	}
}

func TestTeamListWarnsWhenItStopsAtThePageLimit(t *testing.T) {
	page := 0
	a := providertest.New(t, func(c providertest.Call) providertest.Reply {
		page++
		at := 10*sharedMaxPages - page
		return providertest.Reply{Body: map[string]any{
			"data":       []any{shared(fmt.Sprintf("id-%d", page), fmt.Sprintf("K%d", page), map[string]any{"createdAt": at})},
			"pagination": map[string]any{"next": at},
		}}
	})
	var logged strings.Builder
	logger := slog.New(slog.NewTextHandler(&logged, nil))
	tm := &team{c: &client{http: a.Deps().HTTPClient, logger: logger}, cfg: teamConfig{TeamID: "team_1"}}
	vars, err := tm.list(context.Background())
	if err != nil || len(vars) != sharedMaxPages {
		t.Fatalf("got %d %v", len(vars), err)
	}
	want := fmt.Sprintf("Vercel shared environment variable listing stopped after %d pages", sharedMaxPages)
	if out := logged.String(); !strings.Contains(out, want) || !strings.Contains(out, "teamId=team_1") || !strings.Contains(out, fmt.Sprintf("count=%d", sharedMaxPages)) {
		t.Fatalf("log %q", out)
	}
}
