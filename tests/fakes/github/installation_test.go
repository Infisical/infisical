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
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/fakes/github"
	"github.com/Infisical/infisical/tests/fakes/oauth"
	"github.com/Infisical/infisical/tests/infra/fakenet"
	"github.com/stretchr/testify/require"
)

func appJWT(t *testing.T) string {
	t.Helper()
	block, _ := pem.Decode([]byte(github.IacAppPrivateKeyPEM))
	key, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	require.NoError(t, err)
	payload, err := json.Marshal(map[string]any{"iss": github.IacAppID, "exp": time.Now().Add(time.Minute).Unix()})
	require.NoError(t, err)
	encode := base64.RawURLEncoding.EncodeToString
	unsigned := encode([]byte(`{"alg":"RS256","typ":"JWT"}`)) + "." + encode(payload)
	digest := sha256.Sum256([]byte(unsigned))
	sig, err := rsa.SignPKCS1v15(rand.Reader, key.(*rsa.PrivateKey), crypto.SHA256, digest[:])
	require.NoError(t, err)
	return unsigned + "." + encode(sig)
}

func TestGitHubFake_InstallationToken(t *testing.T) {
	// Setup
	fake := fakenet.New(github.Service, oauth.GitHub)
	ts := httptest.NewServer(fake)
	admin := httptest.NewServer(fake.Admin(nil))
	t.Cleanup(ts.Close)
	t.Cleanup(admin.Close)
	const account = "personal-installation"
	gh := github.Open(t, admin.URL, account)
	gh.Seed(t, github.Account{Login: "example", PersonalApp: true, Installed: true})
	gh.Seed(t, github.RepoAt("example/first", "main", "0123456789", nil))
	gh.Seed(t, github.RepoAt("example/second", "main", "abcd012345", nil))
	raw, err := json.Marshal(map[string]string{"code": account, "client_id": oauth.GitHubClientID, "client_secret": oauth.GitHubClientSecret})
	require.NoError(t, err)
	req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, ts.URL+"/login/oauth/access_token", bytes.NewReader(raw))
	require.NoError(t, err)
	req.Header.Set("Content-Type", "application/json")
	req.Host = oauth.GitHub.Host()
	response, err := ts.Client().Do(req)
	require.NoError(t, err)
	defer response.Body.Close()
	require.Equal(t, http.StatusOK, response.StatusCode)
	var callback struct {
		AccessToken string `json:"access_token"`
	}
	require.NoError(t, json.NewDecoder(response.Body).Decode(&callback))
	code, body := do(t, ts, http.MethodGet, callback.AccessToken, "/user/installations", nil)
	require.Equalf(t, http.StatusOK, code, "%s", body)
	jwt := appJWT(t)
	url := "/app/installations/" + github.InstallationIDString(account)
	code, body = do(t, ts, http.MethodGet, jwt, url, nil)
	require.Equalf(t, http.StatusOK, code, "%s", body)
	first := github.RepositoryID("example/first")

	// Action
	code, body = do(t, ts, http.MethodPost, jwt, url+"/access_tokens", map[string]any{"repository_ids": []int64{first}, "permissions": map[string]string{"contents": "read"}})
	require.Equalf(t, http.StatusCreated, code, "%s", body)
	var issued struct {
		Token string `json:"token"`
	}
	require.NoError(t, json.Unmarshal(body, &issued))
	code, body = do(t, ts, http.MethodGet, issued.Token, "/installation/repositories", nil)

	// Assert
	require.Equalf(t, http.StatusOK, code, "%s", body)
	require.Contains(t, string(body), "example/first")
	require.NotContains(t, string(body), "example/second")
	tokens := gh.State(t).InstallationTokens
	require.Len(t, tokens, 1)
	require.Equal(t, []int64{first}, tokens[0].RepositoryIDs)
	require.Equal(t, map[string]string{"contents": "read", "metadata": "read"}, tokens[0].Permissions)
	code, body = do(t, ts, http.MethodDelete, issued.Token, "/installation/token", nil)
	require.Equalf(t, http.StatusNoContent, code, "%s", body)
	require.True(t, gh.State(t).InstallationTokens[0].Revoked)
	code, _ = do(t, ts, http.MethodGet, issued.Token, "/installation/repositories", nil)
	require.Equal(t, http.StatusUnauthorized, code)
	code, _ = do(t, ts, http.MethodPost, jwt, url+"/access_tokens", map[string]any{"repository_ids": []int64{github.RepositoryID("example/third")}})
	require.Equal(t, http.StatusUnprocessableEntity, code)
	require.Len(t, gh.State(t).InstallationTokens, 1)
}
