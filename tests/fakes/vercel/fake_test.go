package vercel_test

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/Infisical/infisical/tests/fakes/vercel"
	"github.com/Infisical/infisical/tests/infra/fakenet"
	"github.com/stretchr/testify/require"
)

const envs = "/v9/projects/prj_app/env"

// A fake is a plain http.Handler, so it is provable without Docker.
func newServer(t *testing.T) *httptest.Server {
	t.Helper()
	ts := httptest.NewServer(fakenet.New(vercel.Service))
	t.Cleanup(ts.Close)
	return ts
}

func do(t *testing.T, ts *httptest.Server, method, token, path string, body any) (int, []byte) {
	t.Helper()
	var r io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		require.NoError(t, err)
		r = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(t.Context(), method, ts.URL+path, r)
	require.NoError(t, err)
	req.Host = vercel.Service.Host()
	req.Header.Set("Authorization", "Bearer "+token)
	res, err := ts.Client().Do(req)
	require.NoError(t, err)
	defer func() { _ = res.Body.Close() }()
	out, err := io.ReadAll(res.Body)
	require.NoError(t, err)
	return res.StatusCode, out
}

func create(t *testing.T, ts *httptest.Server, token, key, value, typ string, target ...string) (int, []byte) {
	t.Helper()
	return do(t, ts, http.MethodPost, token, "/v10/projects/prj_app/env?teamId=team_1",
		map[string]any{"key": key, "value": value, "type": typ, "target": target})
}

type listed struct {
	Envs []struct {
		ID    string `json:"id"`
		Key   string `json:"key"`
		Value string `json:"value"`
	} `json:"envs"`
}

func list(t *testing.T, ts *httptest.Server, token string) listed {
	t.Helper()
	code, body := do(t, ts, http.MethodGet, token, envs+"?teamId=team_1", nil)
	require.Equalf(t, http.StatusOK, code, "list: %s", body)
	var out listed
	require.NoError(t, json.Unmarshal(body, &out))
	return out
}

func TestFake_Env(t *testing.T) {
	t.Parallel()

	t.Run("should reject a key that starts with a digit or has other characters, with Vercel's code", func(t *testing.T) {
		t.Parallel()
		ts := newServer(t)

		for _, key := range []string{"1API_KEY", "API-KEY", "API KEY"} {
			code, body := create(t, ts, "tok", key, "v", "encrypted", "production")

			require.Equalf(t, http.StatusBadRequest, code, "%s: %s", key, body)
			require.Contains(t, string(body), `"code":"env_key_invalid_characters"`)
		}
		require.Empty(t, list(t, ts, "tok").Envs)
	})

	t.Run("should list an encrypted value as ciphertext and return the plaintext when read by id", func(t *testing.T) {
		t.Parallel()
		ts := newServer(t)
		code, body := create(t, ts, "tok", "API_KEY", "plain-value", "encrypted", "production")
		require.Equalf(t, http.StatusCreated, code, "%s", body)

		got := list(t, ts, "tok")
		require.Len(t, got.Envs, 1)
		require.NotEqual(t, "plain-value", got.Envs[0].Value)

		code, body = do(t, ts, http.MethodGet, "tok", envs+"/"+got.Envs[0].ID, nil)
		require.Equalf(t, http.StatusOK, code, "%s", body)
		require.Contains(t, string(body), `"value":"plain-value"`)
	})

	t.Run("should refuse a second record for the same key and target", func(t *testing.T) {
		t.Parallel()
		ts := newServer(t)
		code, _ := create(t, ts, "tok", "API_KEY", "a", "encrypted", "production")
		require.Equal(t, http.StatusCreated, code)

		code, body := create(t, ts, "tok", "API_KEY", "b", "encrypted", "production")

		require.Equalf(t, http.StatusBadRequest, code, "%s", body)
		require.Contains(t, string(body), `"code":"ENV_CONFLICT"`)
		require.Len(t, list(t, ts, "tok").Envs, 1)
	})

	t.Run("should update and delete a record by id", func(t *testing.T) {
		t.Parallel()
		ts := newServer(t)
		_, _ = create(t, ts, "tok", "API_KEY", "old", "encrypted", "production")
		id := list(t, ts, "tok").Envs[0].ID

		code, body := do(t, ts, http.MethodPatch, "tok", envs+"/"+id, map[string]any{"value": "new", "type": "encrypted"})
		require.Equalf(t, http.StatusOK, code, "%s", body)
		_, body = do(t, ts, http.MethodGet, "tok", envs+"/"+id, nil)
		require.Contains(t, string(body), `"value":"new"`)

		code, body = do(t, ts, http.MethodDelete, "tok", envs+"/"+id, nil)
		require.Equalf(t, http.StatusOK, code, "%s", body)
		require.Empty(t, list(t, ts, "tok").Envs)
	})

	t.Run("should write the valid items of a batch and list the refused ones under failed", func(t *testing.T) {
		t.Parallel()
		ts := newServer(t)

		code, body := do(t, ts, http.MethodPost, "tok", "/v10/projects/prj_app/env?upsert=true", []map[string]any{
			{"key": "API_KEY", "value": "v", "type": "encrypted", "target": []string{"production"}},
			{"key": "1BAD", "value": "v", "type": "encrypted", "target": []string{"production"}},
		})

		require.Equalf(t, http.StatusCreated, code, "%s", body)
		require.Contains(t, string(body), `"envVarKey":"1BAD"`)
		require.Len(t, list(t, ts, "tok").Envs, 1)
	})

	t.Run("should answer 400 with every failure when nothing in a batch is accepted", func(t *testing.T) {
		t.Parallel()
		ts := newServer(t)

		code, body := do(t, ts, http.MethodPost, "tok", "/v10/projects/prj_app/env?upsert=true", []map[string]any{
			{"key": "1BAD", "value": "v", "type": "encrypted", "target": []string{"production"}},
			{"key": "ALSO-BAD", "value": "v", "type": "encrypted", "target": []string{"production"}},
		})

		require.Equalf(t, http.StatusBadRequest, code, "%s", body)
		require.Contains(t, string(body), `"envVarKey":"ALSO-BAD"`)
	})

	t.Run("should update the matching record in place when upserting the same key and target", func(t *testing.T) {
		t.Parallel()
		ts := newServer(t)
		_, _ = create(t, ts, "tok", "API_KEY", "old", "encrypted", "production")
		id := list(t, ts, "tok").Envs[0].ID

		code, body := do(t, ts, http.MethodPost, "tok", "/v10/projects/prj_app/env?upsert=true", []map[string]any{
			{"key": "API_KEY", "value": "new", "type": "encrypted", "target": []string{"production"}},
		})

		require.Equalf(t, http.StatusCreated, code, "%s", body)
		got := list(t, ts, "tok").Envs
		require.Len(t, got, 1)
		require.Equal(t, id, got[0].ID)
		_, body = do(t, ts, http.MethodGet, "tok", envs+"/"+id, nil)
		require.Contains(t, string(body), `"value":"new"`)
	})

	t.Run("should split a record covering several targets when upserting one of them", func(t *testing.T) {
		t.Parallel()
		ts := newServer(t)
		_, _ = create(t, ts, "tok", "API_KEY", "shared", "encrypted", "production", "preview")

		code, body := do(t, ts, http.MethodPost, "tok", "/v10/projects/prj_app/env?upsert=true", []map[string]any{
			{"key": "API_KEY", "value": "prod", "type": "encrypted", "target": []string{"production"}},
		})

		require.Equalf(t, http.StatusCreated, code, "%s", body)
		values := map[string]string{}
		for _, e := range list(t, ts, "tok").Envs {
			_, raw := do(t, ts, http.MethodGet, "tok", envs+"/"+e.ID, nil)
			var full struct {
				Value  string   `json:"value"`
				Target []string `json:"target"`
			}
			require.NoError(t, json.Unmarshal(raw, &full))
			values[full.Target[0]] = full.Value
		}
		require.Equal(t, map[string]string{"preview": "shared", "production": "prod"}, values)
	})

	t.Run("should delete many by id, skipping ids that are gone, and answer 404 when none exist", func(t *testing.T) {
		t.Parallel()
		ts := newServer(t)
		_, _ = create(t, ts, "tok", "API_KEY", "v", "encrypted", "production")
		id := list(t, ts, "tok").Envs[0].ID

		code, body := do(t, ts, http.MethodDelete, "tok", "/v1/projects/prj_app/env", map[string]any{"ids": []string{id, "env_gone"}})
		require.Equalf(t, http.StatusOK, code, "%s", body)
		require.Empty(t, list(t, ts, "tok").Envs)

		code, _ = do(t, ts, http.MethodDelete, "tok", "/v1/projects/prj_app/env", map[string]any{"ids": []string{id}})
		require.Equal(t, http.StatusNotFound, code)
	})

	t.Run("should keep each token's projects apart", func(t *testing.T) {
		t.Parallel()
		ts := newServer(t)
		_, _ = create(t, ts, "tok-a", "API_KEY", "a", "encrypted", "production")

		require.Empty(t, list(t, ts, "tok-b").Envs)
		require.Len(t, list(t, ts, "tok-a").Envs, 1)
	})
}

func TestFake_EnvTypes(t *testing.T) {
	t.Parallel()

	t.Run("should refuse a sensitive variable for the development environment", func(t *testing.T) {
		t.Parallel()
		ts := newServer(t)

		code, body := create(t, ts, "tok", "API_KEY", "v", "sensitive", "development")

		require.Equalf(t, http.StatusBadRequest, code, "%s", body)
		require.Empty(t, list(t, ts, "tok").Envs)
	})

	t.Run("should refuse an update that moves a variable to or from sensitive", func(t *testing.T) {
		t.Parallel()
		ts := newServer(t)
		_, _ = create(t, ts, "tok", "SECRET", "v", "sensitive", "production")
		_, _ = create(t, ts, "tok", "PLAIN", "v", "encrypted", "production")
		ids := map[string]string{}
		for _, e := range list(t, ts, "tok").Envs {
			ids[e.Key] = e.ID
		}

		offCode, _ := do(t, ts, http.MethodPatch, "tok", envs+"/"+ids["SECRET"], map[string]any{"type": "encrypted", "value": "x"})
		onCode, _ := do(t, ts, http.MethodPatch, "tok", envs+"/"+ids["PLAIN"], map[string]any{"type": "sensitive", "value": "x"})

		require.Equal(t, http.StatusBadRequest, offCode)
		require.Equal(t, http.StatusBadRequest, onCode)
		_, body := do(t, ts, http.MethodGet, "tok", envs+"/"+ids["PLAIN"], nil)
		require.Contains(t, string(body), `"value":"v"`)
	})

	t.Run("should never return a sensitive value, even when read by id", func(t *testing.T) {
		t.Parallel()
		ts := newServer(t)
		_, _ = create(t, ts, "tok", "SECRET", "hidden", "sensitive", "production")
		id := list(t, ts, "tok").Envs[0].ID

		_, body := do(t, ts, http.MethodGet, "tok", envs+"/"+id, nil)

		require.NotContains(t, string(body), "hidden")
	})

	t.Run("should clear a comment when an upsert is sent without one", func(t *testing.T) {
		t.Parallel()
		ts := newServer(t)
		code, _ := do(t, ts, http.MethodPost, "tok", "/v10/projects/prj_app/env", map[string]any{
			"key": "API_KEY", "value": "v", "type": "encrypted", "target": []string{"production"}, "comment": "keep me",
		})
		require.Equal(t, http.StatusCreated, code)

		_, _ = do(t, ts, http.MethodPost, "tok", "/v10/projects/prj_app/env?upsert=true", []map[string]any{
			{"key": "API_KEY", "value": "v2", "type": "encrypted", "target": []string{"production"}},
		})

		_, body := do(t, ts, http.MethodGet, "tok", envs+"/"+list(t, ts, "tok").Envs[0].ID, nil)
		require.NotContains(t, string(body), "keep me")
	})
}

const sharedEnvs = "/v1/env"

type sharedPage struct {
	Data []struct {
		ID        string `json:"id"`
		Key       string `json:"key"`
		CreatedAt int64  `json:"createdAt"`
	} `json:"data"`
	Pagination struct {
		Next *int64 `json:"next"`
	} `json:"pagination"`
}

func listShared(t *testing.T, ts *httptest.Server, query string) sharedPage {
	t.Helper()
	code, body := do(t, ts, http.MethodGet, "tok", sharedEnvs+"?teamId=team_1&"+query, nil)
	require.Equalf(t, http.StatusOK, code, "list: %s", body)
	var out sharedPage
	require.NoError(t, json.Unmarshal(body, &out))
	return out
}

func createShared(t *testing.T, ts *httptest.Server, body map[string]any) (int, []byte) {
	t.Helper()
	return do(t, ts, http.MethodPost, "tok", sharedEnvs+"?teamId=team_1", body)
}

func evs(keys ...string) []map[string]any {
	out := []map[string]any{}
	for _, k := range keys {
		out = append(out, map[string]any{"key": k, "value": k + "-value"})
	}
	return out
}

func TestFake_SharedEnv(t *testing.T) {
	t.Parallel()

	t.Run("should give every variable of one create the same createdAt and page past the tie with until and exclude_ids", func(t *testing.T) {
		t.Parallel()
		ts := newServer(t)
		code, body := createShared(t, ts, map[string]any{"evs": evs("A", "B", "C"), "type": "encrypted", "target": []string{"production"}})
		require.Equalf(t, http.StatusCreated, code, "%s", body)

		first := listShared(t, ts, "limit=2")
		require.Len(t, first.Data, 2)
		require.Equal(t, first.Data[0].CreatedAt, first.Data[1].CreatedAt)
		require.NotNil(t, first.Pagination.Next)

		rest := listShared(t, ts, fmt.Sprintf("limit=2&until=%d&exclude_ids=%s,%s",
			*first.Pagination.Next+1, first.Data[0].ID, first.Data[1].ID))
		require.Len(t, rest.Data, 1)
		require.Nil(t, rest.Pagination.Next)
		require.NotContains(t, []string{first.Data[0].Key, first.Data[1].Key}, rest.Data[0].Key)
	})

	t.Run("should refuse a key whose targets overlap another record's, and accept one whose do not", func(t *testing.T) {
		t.Parallel()
		ts := newServer(t)
		_, _ = createShared(t, ts, map[string]any{"evs": evs("A"), "type": "encrypted", "target": []string{"production", "preview"}})

		clash, body := createShared(t, ts, map[string]any{"evs": evs("A"), "type": "encrypted", "target": []string{"preview"}})
		require.Equalf(t, http.StatusBadRequest, clash, "%s", body)
		require.Contains(t, string(body), `"envVarKey":"A"`)

		apart, body := createShared(t, ts, map[string]any{"evs": evs("A"), "type": "encrypted", "target": []string{"development"}})
		require.Equalf(t, http.StatusCreated, apart, "%s", body)
		require.Len(t, listShared(t, ts, "").Data, 2)
	})

	t.Run("should refuse a second record applying to every custom environment for the same key", func(t *testing.T) {
		t.Parallel()
		ts := newServer(t)
		_, _ = createShared(t, ts, map[string]any{"evs": evs("A"), "type": "encrypted", "applyToAllCustomEnvironments": true})

		code, body := createShared(t, ts, map[string]any{"evs": evs("A"), "type": "encrypted", "applyToAllCustomEnvironments": true})

		require.Equalf(t, http.StatusBadRequest, code, "%s", body)
	})

	t.Run("should list an encrypted value as ciphertext and return the plaintext when read by id", func(t *testing.T) {
		t.Parallel()
		ts := newServer(t)
		_, _ = createShared(t, ts, map[string]any{"evs": evs("A"), "type": "encrypted", "target": []string{"production"}})
		id := listShared(t, ts, "").Data[0].ID

		_, listed := do(t, ts, http.MethodGet, "tok", sharedEnvs, nil)
		_, read := do(t, ts, http.MethodGet, "tok", sharedEnvs+"/"+id, nil)

		require.NotContains(t, string(listed), "A-value")
		require.Contains(t, string(read), `"value":"A-value"`)
	})

	t.Run("should update by id, making a variable sensitive but refusing to make one plain again", func(t *testing.T) {
		t.Parallel()
		ts := newServer(t)
		_, _ = createShared(t, ts, map[string]any{"evs": evs("A"), "type": "encrypted", "target": []string{"production"}})
		id := listShared(t, ts, "").Data[0].ID

		on, body := do(t, ts, http.MethodPatch, "tok", sharedEnvs, map[string]any{"updates": map[string]any{id: map[string]any{"type": "sensitive", "value": "new"}}})
		require.Equalf(t, http.StatusOK, on, "%s", body)

		off, body := do(t, ts, http.MethodPatch, "tok", sharedEnvs, map[string]any{"updates": map[string]any{id: map[string]any{"type": "encrypted"}}})
		require.Equalf(t, http.StatusBadRequest, off, "%s", body)
		require.Contains(t, string(body), `"id":"`+id+`"`)
	})

	t.Run("should delete by id and list the ids that do not exist under failed", func(t *testing.T) {
		t.Parallel()
		ts := newServer(t)
		_, _ = createShared(t, ts, map[string]any{"evs": evs("A"), "type": "encrypted", "target": []string{"production"}})
		id := listShared(t, ts, "").Data[0].ID

		code, body := do(t, ts, http.MethodDelete, "tok", sharedEnvs, map[string]any{"ids": []string{id, "env_gone"}})

		require.Equalf(t, http.StatusOK, code, "%s", body)
		require.Contains(t, string(body), `"code":"id_not_found"`)
		require.Empty(t, listShared(t, ts, "").Data)
	})
}

func TestFake_Listing(t *testing.T) {
	t.Parallel()

	t.Run("should list a team's projects matching the search, with custom environments and branches", func(t *testing.T) {
		t.Parallel()
		ts, admin := fakenet.ServeInProcess(t, vercel.Service)
		cp := vercel.Open(t, admin, "tok")
		cp.Seed(t,
			vercel.SeedTeam(vercel.Team{ID: "team_1", Name: "Acme", Slug: "acme"}),
			vercel.SeedProject("prj_web", vercel.Project{Name: "web", TeamID: "team_1",
				CustomEnvironments: []vercel.CustomEnvironment{{ID: "env_staging", Slug: "staging"}},
				Branches:           []string{"main", "staging"}}),
			vercel.SeedProject("prj_api", vercel.Project{Name: "api", TeamID: "team_1"}),
			vercel.SeedProject("prj_mine", vercel.Project{Name: "mine"}),
		)

		_, projects := do(t, ts, http.MethodGet, "tok", "/v10/projects?teamId=team_1&search=we", nil)
		_, personal := do(t, ts, http.MethodGet, "tok", "/v10/projects?teamId=user_harness", nil)
		_, customEnvs := do(t, ts, http.MethodGet, "tok", "/v10/projects/web/custom-environments?teamId=team_1", nil)
		_, branches := do(t, ts, http.MethodGet, "tok", "/v1/integrations/git-branches?projectId=prj_web", nil)

		require.Contains(t, string(projects), `"id":"prj_web"`)
		require.NotContains(t, string(projects), "prj_api")
		require.Contains(t, string(personal), `"id":"prj_mine"`)
		require.NotContains(t, string(personal), "prj_web")
		require.Contains(t, string(customEnvs), `"id":"env_staging"`)
		require.Contains(t, string(branches), `"ref":"staging"`)
	})
}
