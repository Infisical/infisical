package github_test

import (
	"bytes"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/fakes/github"
	"github.com/Infisical/infisical/tests/infra/fakenet"
	"github.com/stretchr/testify/require"
	"golang.org/x/crypto/nacl/box"
)

const repo = "/repos/acme/app/actions/secrets"

// A fake is a plain http.Handler, so it is provable without Docker.
func newServer(t *testing.T) *httptest.Server {
	t.Helper()
	ts := httptest.NewServer(fakenet.New(github.Service))
	t.Cleanup(ts.Close)
	return ts
}

func send(t *testing.T, ts *httptest.Server, method, host, token, path string, body any) *http.Response {
	t.Helper()
	var r io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		require.NoError(t, err)
		r = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(t.Context(), method, ts.URL+path, r)
	require.NoError(t, err)
	req.Host = host
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	res, err := ts.Client().Do(req)
	require.NoError(t, err)
	t.Cleanup(func() { _ = res.Body.Close() })
	return res
}

func do(t *testing.T, ts *httptest.Server, method, token, path string, body any) (int, []byte) {
	t.Helper()
	res := send(t, ts, method, "api.github.com", token, path, body)
	out, err := io.ReadAll(res.Body)
	require.NoError(t, err)
	return res.StatusCode, out
}

// seal encrypts the way the product does.
func seal(t *testing.T, ts *httptest.Server, token, scope, value string) (encrypted, keyID string) {
	t.Helper()
	code, body := do(t, ts, http.MethodGet, token, scope+"/public-key", nil)
	require.Equalf(t, http.StatusOK, code, "public-key: %s", body)

	var pk struct {
		KeyID string `json:"key_id"`
		Key   string `json:"key"`
	}
	require.NoError(t, json.Unmarshal(body, &pk))
	raw, err := base64.StdEncoding.DecodeString(pk.Key)
	require.NoError(t, err)

	var pub [32]byte
	copy(pub[:], raw)
	sealed, err := box.SealAnonymous(nil, []byte(value), &pub, rand.Reader)
	require.NoError(t, err)
	return base64.StdEncoding.EncodeToString(sealed), pk.KeyID
}

func put(t *testing.T, ts *httptest.Server, token, name, encrypted, keyID string) (int, []byte) {
	t.Helper()
	return do(t, ts, http.MethodPut, token, repo+"/"+name,
		map[string]string{"encrypted_value": encrypted, "key_id": keyID})
}

func TestGitHubFake_Secrets(t *testing.T) {
	t.Run("should list a secret when a sealed value is stored", func(t *testing.T) {
		// Setup
		ts := newServer(t)
		enc, keyID := seal(t, ts, "ghp_a", repo, "postgres://db/app")

		// Action
		code, body := put(t, ts, "ghp_a", "DB_URL", enc, keyID)

		// Assert
		require.Equalf(t, http.StatusCreated, code, "PUT: %s", body)
		_, list := do(t, ts, http.MethodGet, "ghp_a", repo, nil)
		require.Contains(t, string(list), "DB_URL")
	})

	t.Run("should refuse a value when it is not a sealed box", func(t *testing.T) {
		// Setup
		ts := newServer(t)
		_, keyID := seal(t, ts, "ghp_a", repo, "ignored")
		plaintext := base64.StdEncoding.EncodeToString([]byte("postgres://db/app"))

		// Action
		code, body := put(t, ts, "ghp_a", "DB_URL", plaintext, keyID)

		// Assert
		require.Equalf(t, http.StatusUnprocessableEntity, code, "PUT of plaintext: %s", body)
	})

	t.Run("should stop listing a secret when it is deleted", func(t *testing.T) {
		// Setup
		ts := newServer(t)
		enc, keyID := seal(t, ts, "ghp_a", repo, "v")
		put(t, ts, "ghp_a", "GONE", enc, keyID)

		// Action
		code, body := do(t, ts, http.MethodDelete, "ghp_a", repo+"/GONE", nil)

		// Assert
		require.Equalf(t, http.StatusNoContent, code, "DELETE: %s", body)
		_, list := do(t, ts, http.MethodGet, "ghp_a", repo, nil)
		require.NotContains(t, string(list), "GONE")
	})

	t.Run("should keep accounts apart when two credentials use one repository", func(t *testing.T) {
		// Setup
		ts := newServer(t)
		enc, keyID := seal(t, ts, "ghp_a", repo, "a-value")

		// Action
		put(t, ts, "ghp_a", "SHARED", enc, keyID)

		// Assert
		_, list := do(t, ts, http.MethodGet, "ghp_b", repo, nil)
		require.NotContains(t, string(list), "SHARED", "credential b can see credential a's secret")
	})

	t.Run("should reach every secret when the listing spans pages", func(t *testing.T) {
		// Setup
		ts := newServer(t)
		enc, keyID := seal(t, ts, "ghp_a", repo, "v")
		for i := range 150 {
			put(t, ts, "ghp_a", fmt.Sprintf("S%03d", i), enc, keyID)
		}

		// Action: walk the pages the way makePaginatedGitHubRequest does.
		first := send(t, ts, http.MethodGet, "api.github.com", "ghp_a", repo+"?per_page=100", nil)
		seen := map[string]bool{}
		for page := 1; page <= 2; page++ {
			_, body := do(t, ts, http.MethodGet, "ghp_a", fmt.Sprintf("%s?per_page=100&page=%d", repo, page), nil)
			var out struct {
				TotalCount int `json:"total_count"`
				Secrets    []struct {
					Name string `json:"name"`
				} `json:"secrets"`
			}
			require.NoError(t, json.Unmarshal(body, &out))
			require.Equal(t, 150, out.TotalCount)
			for _, s := range out.Secrets {
				seen[s.Name] = true
			}
		}

		// Assert
		require.Contains(t, first.Header.Get("Link"), `rel="last"`, "the client parses rel=last for a page count")
		require.Len(t, seen, 150)
	})

	t.Run("should keep Dependabot secrets apart when Actions uses the same repository", func(t *testing.T) {
		// Setup
		ts := newServer(t)
		const dependabot = "/repos/acme/app/dependabot/secrets"
		enc, keyID := seal(t, ts, "ghp_a", dependabot, "registry-token")

		// Action
		code, body := do(t, ts, http.MethodPut, "ghp_a", dependabot+"/NPM_TOKEN",
			map[string]string{"encrypted_value": enc, "key_id": keyID})

		// Assert
		require.Equalf(t, http.StatusCreated, code, "PUT: %s", body)
		_, own := do(t, ts, http.MethodGet, "ghp_a", dependabot, nil)
		require.Contains(t, string(own), "NPM_TOKEN")
		_, actions := do(t, ts, http.MethodGet, "ghp_a", repo, nil)
		require.NotContains(t, string(actions), "NPM_TOKEN", "a Dependabot secret leaked into Actions secrets")
	})

	t.Run("should refuse an organization secret when it has no visibility", func(t *testing.T) {
		// Setup
		ts := newServer(t)
		const org = "/orgs/acme/codespaces/secrets"
		enc, keyID := seal(t, ts, "ghp_a", org, "v")

		// Action
		code, body := do(t, ts, http.MethodPut, "ghp_a", org+"/TOKEN",
			map[string]string{"encrypted_value": enc, "key_id": keyID})

		// Assert
		require.Equalf(t, http.StatusUnprocessableEntity, code, "PUT without visibility: %s", body)
		_, list := do(t, ts, http.MethodGet, "ghp_a", org, nil)
		require.NotContains(t, string(list), "TOKEN")
	})
}

func TestFakenet_Dispatch(t *testing.T) {
	t.Run("should refuse by name when the host has no fake", func(t *testing.T) {
		// Setup
		ts := newServer(t)

		// Action
		res := send(t, ts, http.MethodGet, "api.checklyhq.com", "", "/v1/accounts", nil)

		// Assert
		require.Equal(t, http.StatusNotImplemented, res.StatusCode)
		body, err := io.ReadAll(res.Body)
		require.NoError(t, err)
		require.Contains(t, string(body), "api.checklyhq.com", "a refusal must name the host")
	})

	t.Run("should refuse when the request carries no credential", func(t *testing.T) {
		// Setup
		ts := newServer(t)

		// Action
		code, body := do(t, ts, http.MethodGet, "", "/user", nil)

		// Assert
		require.Equalf(t, http.StatusNotImplemented, code, "%s", body)
	})
}

// appJWT is what an app signs to act as itself.
func appJWT(t *testing.T, appID, privateKeyPEM string) string {
	t.Helper()
	block, _ := pem.Decode([]byte(privateKeyPEM))
	key, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	require.NoError(t, err)
	encode := base64.RawURLEncoding.EncodeToString
	signed := encode([]byte(`{"alg":"RS256","typ":"JWT"}`)) + "." +
		encode(fmt.Appendf(nil, `{"iss":%q,"exp":%d}`, appID, time.Now().Add(time.Minute).Unix()))
	digest := sha256.Sum256([]byte(signed))
	signature, err := rsa.SignPKCS1v15(rand.Reader, key.(*rsa.PrivateKey), crypto.SHA256, digest[:])
	require.NoError(t, err)
	return signed + "." + encode(signature)
}

func installationToken(t *testing.T, ts *httptest.Server, installationID int64, jwt string) (int, string) {
	t.Helper()
	code, body := do(t, ts, http.MethodPost, jwt, fmt.Sprintf("/app/installations/%d/access_tokens", installationID), nil)
	var out struct {
		Token string `json:"token"`
	}
	require.NoError(t, json.Unmarshal(body, &out))
	return code, out.Token
}

func TestGitHubFake_Apps(t *testing.T) {
	t.Run("should mint a token for each app's installation only when that app signs for it", func(t *testing.T) {
		// Setup
		ts, adminURL := fakenet.ServeInProcess(t, github.Service)
		github.Open(t, adminURL, "user-a").Seed(t, github.AppInstalled(), github.RadarInstalled())
		code, listed := do(t, ts, http.MethodGet, "user-a", "/user/installations", nil)
		require.Equal(t, http.StatusOK, code)
		iac, radar := github.InstallationID("user-a"), github.RadarInstallationID("user-a")
		iacJWT := appJWT(t, github.IacAppID, github.IacAppPrivateKeyPEM)
		radarJWT := appJWT(t, github.RadarAppID, github.RadarAppPrivateKeyPEM)

		// Action
		iacCode, iacToken := installationToken(t, ts, iac, iacJWT)
		radarCode, radarToken := installationToken(t, ts, radar, radarJWT)
		crossed, _ := installationToken(t, ts, radar, iacJWT)
		forged, _ := installationToken(t, ts, radar, appJWT(t, github.RadarAppID, github.IacAppPrivateKeyPEM))

		// Assert
		require.Contains(t, string(listed), fmt.Sprint(iac))
		require.Contains(t, string(listed), fmt.Sprint(radar))
		require.Equal(t, http.StatusCreated, iacCode)
		require.Equal(t, http.StatusCreated, radarCode)
		require.NotEqual(t, iacToken, radarToken)
		require.Equal(t, http.StatusNotImplemented, crossed)
		require.Equal(t, http.StatusNotImplemented, forged)
	})

	t.Run("should not serve an installation of an app the account did not install", func(t *testing.T) {
		// Setup
		ts, adminURL := fakenet.ServeInProcess(t, github.Service)
		github.Open(t, adminURL, "user-b").Seed(t, github.AppInstalled())
		_, listed := do(t, ts, http.MethodGet, "user-b", "/user/installations", nil)
		radar := github.RadarInstallationID("user-b")

		// Action
		code, _ := installationToken(t, ts, radar, appJWT(t, github.RadarAppID, github.RadarAppPrivateKeyPEM))

		// Assert
		require.NotContains(t, string(listed), fmt.Sprint(radar))
		require.Equal(t, http.StatusNotFound, code)
	})
}

// newCheckedRepo is acme/app with main at base and a commit on top of it, and a token of the
// Radar app's installation.
func newCheckedRepo(t *testing.T) (ts *httptest.Server, gh *github.ControlPlane, token string) {
	t.Helper()
	ts, adminURL := fakenet.ServeInProcess(t, github.Service)
	fakenet.Track(t, adminURL, github.Service.Host(), "user-c")
	gh = github.Open(t, adminURL, "user-c")
	commit := func(sha, parent, file string) any {
		return github.CommitAt("acme/app", github.CommitDetail{
			Commit:  github.Commit{SHA: sha, Message: "add " + file},
			Parents: []string{parent},
			Files:   []github.CommitFile{github.FileAdded(file, "one\ntwo\n")},
		})
	}
	gh.Seed(t, github.RadarInstalled(), github.RepoAt("acme/app", "main", "base000", nil),
		commit("first00", "base000", "a.txt"), commit("second0", "first00", "b.txt"))
	do(t, ts, http.MethodGet, "user-c", "/user/installations", nil)
	code, token := installationToken(t, ts, github.RadarInstallationID("user-c"),
		appJWT(t, github.RadarAppID, github.RadarAppPrivateKeyPEM))
	require.Equal(t, http.StatusCreated, code)
	return ts, gh, token
}

func TestGitHubFake_Commits(t *testing.T) {
	t.Run("should list the commits the head adds to the base, oldest first and a page at a time", func(t *testing.T) {
		// Setup
		ts, _, token := newCheckedRepo(t)
		shas := func(path string) (out []string, total int) {
			code, body := do(t, ts, http.MethodGet, token, path, nil)
			require.Equalf(t, http.StatusOK, code, "%s", body)
			var in struct {
				TotalCommits int `json:"total_commits"`
				Commits      []struct {
					SHA string `json:"sha"`
				} `json:"commits"`
			}
			require.NoError(t, json.Unmarshal(body, &in))
			for _, commit := range in.Commits {
				out = append(out, commit.SHA)
			}
			return out, in.TotalCommits
		}

		// Action
		all, total := shas("/repos/acme/app/compare/main...second0")
		second, _ := shas("/repos/acme/app/compare/main...second0?per_page=1&page=2")
		missing, _ := do(t, ts, http.MethodGet, token, "/repos/acme/app/compare/main...unknown", nil)

		// Assert
		require.Equal(t, []string{"first00", "second0"}, all)
		require.Equal(t, 2, total)
		require.Equal(t, []string{"second0"}, second)
		require.Equal(t, http.StatusNotFound, missing)
	})

	t.Run("should serve the diff of each file a commit changed", func(t *testing.T) {
		// Setup
		ts, _, token := newCheckedRepo(t)

		// Action
		code, body := do(t, ts, http.MethodGet, token, "/repos/acme/app/commits/first00", nil)

		// Assert
		require.Equal(t, http.StatusOK, code)
		var commit struct {
			Parents []struct {
				SHA string `json:"sha"`
			} `json:"parents"`
			Files []struct {
				Filename  string `json:"filename"`
				Additions int    `json:"additions"`
				Patch     string `json:"patch"`
			} `json:"files"`
		}
		require.NoError(t, json.Unmarshal(body, &commit))
		require.Equal(t, "base000", commit.Parents[0].SHA)
		require.Len(t, commit.Files, 1)
		require.Equal(t, "a.txt", commit.Files[0].Filename)
		require.Equal(t, 2, commit.Files[0].Additions)
		require.Equal(t, "@@ -0,0 +1,2 @@\n+one\n+two", commit.Files[0].Patch)
	})
}

func TestGitHubFake_CheckRuns(t *testing.T) {
	const runs = "/repos/acme/app/check-runs"
	create := func(t *testing.T, ts *httptest.Server, token string, body map[string]any) (int, string) {
		t.Helper()
		code, raw := do(t, ts, http.MethodPost, token, runs, body)
		var out struct {
			ID int64 `json:"id"`
		}
		require.NoError(t, json.Unmarshal(raw, &out))
		return code, fmt.Sprintf("%s/%d", runs, out.ID)
	}
	queued := map[string]any{"name": "Scan", "head_sha": "second0", "external_id": "scan-1", "status": "queued"}
	failed := map[string]any{
		"status": "completed", "conclusion": "failure",
		"output": map[string]any{"title": "1 found", "summary": "Rotate it", "annotations": []any{
			map[string]any{"path": "b.txt", "start_line": 1, "end_line": 1, "annotation_level": "failure", "message": "here"},
		}},
		"actions": []any{map[string]any{"label": "Skip", "description": "Skip it", "identifier": "skip"}},
	}

	t.Run("should keep a run's conclusion, annotations and buttons when its app completes it", func(t *testing.T) {
		// Setup
		ts, gh, token := newCheckedRepo(t)
		code, run := create(t, ts, token, queued)
		require.Equal(t, http.StatusCreated, code)

		// Action
		updated, _ := do(t, ts, http.MethodPatch, token, run, failed)
		more, _ := do(t, ts, http.MethodPatch, token, run, map[string]any{"output": failed["output"]})

		// Assert
		require.Equal(t, http.StatusOK, updated)
		require.Equal(t, http.StatusOK, more)
		completed := gh.ExpectEvent[github.CheckRunCompleted](t, nil)
		require.Equal(t, "scan-1", completed.ExternalID)
		require.Equal(t, "failure", completed.Conclusion)
		checks := gh.Checks(t, "acme/app", "second0")
		require.Len(t, checks, 1)
		require.Len(t, checks[0].Annotations, 2, "a later update's annotations replaced the earlier ones")
		require.Equal(t, "skip", checks[0].Actions[0].Identifier)
	})

	t.Run("should count only the newest run of a check on a commit", func(t *testing.T) {
		// Setup
		ts, gh, token := newCheckedRepo(t)
		_, first := create(t, ts, token, queued)
		do(t, ts, http.MethodPatch, token, first, failed)
		create(t, ts, token, map[string]any{"name": "Scan", "head_sha": "second0", "conclusion": "success"})
		list := func(query string) (total int) {
			code, body := do(t, ts, http.MethodGet, token, "/repos/acme/app/commits/second0/check-runs"+query, nil)
			require.Equal(t, http.StatusOK, code)
			var out struct {
				TotalCount int `json:"total_count"`
			}
			require.NoError(t, json.Unmarshal(body, &out))
			return out.TotalCount
		}

		// Action
		latest, all, other := list("?app_id="+github.RadarAppID), list("?filter=all"), list("?check_name=Lint")

		// Assert
		require.Equal(t, 1, latest)
		require.Equal(t, 2, all)
		require.Zero(t, other)
		checks := gh.Checks(t, "acme/app", "second0")
		require.Len(t, checks, 1)
		require.Equal(t, "success", checks[0].Conclusion)
	})

	t.Run("should refuse a run GitHub would refuse and keep none", func(t *testing.T) {
		// Setup
		ts, gh, token := newCheckedRepo(t)

		// Action
		byUser, _ := create(t, ts, "user-c", queued)
		noCommit, _ := create(t, ts, token, map[string]any{"name": "Scan", "head_sha": "unknown"})
		noConclusion, _ := create(t, ts, token, map[string]any{"name": "Scan", "head_sha": "second0", "status": "completed"})
		longLabel, _ := create(t, ts, token, map[string]any{"name": "Scan", "head_sha": "second0", "actions": []any{
			map[string]any{"label": "Skip because it is a false positive", "description": "Skip", "identifier": "skip"},
		}})

		// Assert
		require.Equal(t, http.StatusForbidden, byUser)
		require.Equal(t, http.StatusUnprocessableEntity, noCommit)
		require.Equal(t, http.StatusUnprocessableEntity, noConclusion)
		require.Equal(t, http.StatusUnprocessableEntity, longLabel)
		require.Empty(t, gh.Checks(t, "acme/app", "second0"))
	})
}
