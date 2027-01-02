package github

import (
	"crypto"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"hash/fnv"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

// What the instance boots with as its IaC GitHub App. The fake checks the app's JWTs against
// the key, and a test signs webhook deliveries with the secret, as GitHub would.
const (
	IacAppID            = "424242"
	IacAppSlug          = "infisical-iac-harness"
	IacAppWebhookSecret = "harness-iac-webhook-secret"
	IacAppPrivateKeyPEM = `-----BEGIN PRIVATE KEY-----
MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQDGnrS383/BCVbh
vEbCj2BwHttPEnw5sfgieS+NVhp181XWJMX97xkt8C2+MjcW2MkXRYZu1oWO6Uyy
BQkAeJZJ3yeXxTTARpPyoE3oPKFrf3BudlBZt4S4NIi0YU/HPpnKP14BBS7bh4TV
tjobRGnp5erax8x1OtfWxuaTAwkZrQ2Ur5TgBjkQ74zEqjH2+ikhyr4b5UGglG2R
szVBKREPFORVPuNYxREORS25F4yGsHzASHiBA1+qw3vFviWnuCCd+ig0pS8iCRxx
0wgvfQJncb4S8CekcotpfgR3ZWmqUkgKmLPo2oQ9C2fNxom5simVyLZLAjazY3JL
fm86/Y01AgMBAAECggEAKNBV/HLZ7rXXl51TwQkrXP7KPA5lXom2nobegaGO4Gv3
WIDH+q1WND1leO7iqRw0/kY4ILCOU1aXfwFP3zvoThfAEAzjERuvrSzJtY438VoH
pXtEeZsfd6a77K0OcrfnbErnKziAb3YCktPWTuIZDYpEX16tIe3MioLmwJDgHtk2
whY1by24bIGRDMYFpxI+b17LLN3ARyzEhvfITQete1jj3c7Gqr7oNj94Qu4qRpnx
56DW/G9iIE/6vE1XTTomz0wM6WtVVd9HhPJJE/SuvfvMN0fDctFIqctYlA7bfgrh
gZJH1pCooqzYk/KLaRGyNzk4x6bExUhYeIAw7PjSpQKBgQDRTTSwEHpZNGfhra/S
La7NaQuFDQd5E05ckvzCF7HnjgkMZ3E7H5EsnqXl4X/gsTHA7J0qaUYNHePJqqG1
Lbhl/OwvLWmihM9PzSe0SZaUL07XScFlZB+DYAGQjWrr+TA4KHYTlgTY+RPOh62P
ecKyj4cjlq8fr39aGAPiKahmGwKBgQDy72QXccn3gT8xnO+lDg2unDDBfsa447Vt
5ipm+wHACg8lpSzUDJ1bghYeL1T2lV8+lPFhknn2HPt3tB3VpygflGWfDDVbW1iu
qTw3lqKmDmtclfi9OMOARSzywZgbUe0+UJWHzelIbdrVKE613HUAMrEezmoB21KZ
3gmqOZ5O7wKBgQDQjrYpmsHPkcDRyFiifpLoa/vmoI0JwIsdA/qJDUNhEM9DZPAX
keT/KTb2UjUymF6TdzNEx5HeECKjGTv5ZY2RUu2mNQJFx0Esq6kcpRc+ocVWEVB8
z7/3EPt+JuycJro9u1OtQJej/M4XxmrTxOiVNR/b/pKSaDXmeHemLQx4cQKBgQCc
nDlRZ9jExzx+9mYDaNjnLOe9hcYEYT+P9qZ1NvG85H85TI9msC8tU+KAWRET2d3J
0Wj+9tfLEooGdEYbeyRBn4AXlV48Y9n61zzrtR9rn7YUvNXa3mIiKfY9FRLC4gDo
gDi1kMgIGlHNwqtjUBjZJNTMQFNUmRhZ+ysN4xEsXwKBgEZVnOtQyYkV+TTvTT2x
lgFpPAytA2EyGvQ7jHhyON2w+298t+yD4X/XlkBg8cr5H0LxtjMi9Iuoe8r7ptkm
6ZWd/WevXKtODLLI5e2KjfJv6nDrhegCJthgDBLVbwSnLrMtMIAr1psl22tk68eB
LS9jR9AKvUFhmfr8e0r7E/mW
-----END PRIVATE KEY-----
`

	installationTokenPrefix = "ghs_"
)

// Installation id to the credential of the account it is installed on. Learned when the account's
// user lists their installations, which Infisical does before it stores an installation id.
var installations sync.Map

// InstallationID is the id of the IaC GitHub App's installation on the account a credential addresses.
func InstallationID(credential string) int64 {
	h := fnv.New64a()
	_, _ = h.Write([]byte(credential))
	return int64(h.Sum64() >> 12)
}

func installationPath(r *http.Request) string {
	rest, ok := strings.CutPrefix(r.URL.Path, "/app/installations/")
	if !ok {
		return ""
	}
	id, _, _ := strings.Cut(rest, "/")
	return id
}

var iacAppPublicKey = sync.OnceValue(func() *rsa.PublicKey {
	block, _ := pem.Decode([]byte(IacAppPrivateKeyPEM))
	key, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		panic(err)
	}
	return &key.(*rsa.PrivateKey).PublicKey
})

// verifyAppJWT accepts what GitHub does from an app: RS256 under the app's key, issued by the
// app, not expired.
func verifyAppJWT(token string) error {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return errors.New("not a JWT")
	}
	signature, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		return err
	}
	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	if err := rsa.VerifyPKCS1v15(iacAppPublicKey(), crypto.SHA256, digest[:], signature); err != nil {
		return err
	}
	raw, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return err
	}
	var claims struct {
		Iss json.RawMessage `json:"iss"`
		Exp int64           `json:"exp"`
	}
	if err := json.Unmarshal(raw, &claims); err != nil {
		return err
	}
	if strings.Trim(string(claims.Iss), `"`) != IacAppID {
		return errors.New("issued by another app")
	}
	if time.Now().Unix() >= claims.Exp {
		return errors.New("expired")
	}
	return nil
}

func (a *Account) appRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /user/installations", a.userInstallations)
	mux.HandleFunc("GET /app/installations/{id}", a.installation)
	mux.HandleFunc("DELETE /installation/token", a.revokeInstallationToken)
	mux.HandleFunc("POST /app/installations/{id}/access_tokens", a.installationToken)
	mux.HandleFunc("GET /installation/repositories", a.installationRepositories)
	mux.HandleFunc("GET /user/installations/{id}/repositories", a.userInstallationRepositories)
}

// RepositoryID is the id GitHub gives a repository, the same for its whole life.
func RepositoryID(fullName string) int64 {
	h := fnv.New32a()
	_, _ = h.Write([]byte(strings.ToLower(fullName)))
	return int64(h.Sum32()) + 1
}

func repositoryJSON(fullName string) map[string]any {
	_, short, _ := strings.Cut(fullName, "/")
	return map[string]any{"id": RepositoryID(fullName), "name": short, "full_name": fullName}
}

func (a *Account) sortedRepos(visibleToUser bool) []string {
	names := make([]string, 0, len(a.Repos))
	for name := range a.Repos {
		if visibleToUser && a.HiddenFromUser[name] {
			continue
		}
		names = append(names, name)
	}
	slices.Sort(names)
	return names
}

// userInstallationRepositories lists what the user can access of the installation: every repository of the account but
// the ones a test hid from the user.
func (a *Account) userInstallationRepositories(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if !a.Installed || r.PathValue("id") != InstallationIDString(bearer(r)) {
		writeErr(w, http.StatusNotFound, "Not Found")
		return
	}
	out := []map[string]any{}
	names := a.sortedRepos(true)
	for _, name := range page(w, r, names) {
		out = append(out, repositoryJSON(name))
	}
	writeJSON(w, http.StatusOK, map[string]any{"total_count": len(names), "repositories": out})
}

func bearer(r *http.Request) string {
	_, token, _ := strings.Cut(r.Header.Get("Authorization"), " ")
	return strings.TrimPrefix(token, installationTokenPrefix)
}

func (a *Account) userInstallations(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	list := []map[string]any{}
	if a.Installed {
		list = append(list, map[string]any{
			"id":      InstallationID(bearer(r)),
			"account": map[string]any{"login": a.Login, "type": "User", "id": 1},
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"total_count": len(list), "installations": list})
}

// installationToken mints a token that addresses the account the installation is on. Scope
// already checked the app's JWT and resolved the installation.
func (a *Account) installationToken(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if !a.Installed {
		writeErr(w, http.StatusNotFound, "Not Found")
		return
	}
	var scope struct {
		Repositories  []string          `json:"repositories"`
		RepositoryIDs []int64           `json:"repository_ids"`
		Permissions   map[string]string `json:"permissions"`
	}
	if r.ContentLength != 0 {
		if err := json.NewDecoder(r.Body).Decode(&scope); err != nil {
			writeErr(w, http.StatusBadRequest, "Problems parsing JSON")
			return
		}
	}
	credential, _ := installations.Load(r.PathValue("id"))
	if a.PersonalApp {
		a.issuePersonalToken(w, credential.(string), scope.RepositoryIDs, scope.Permissions)
		return
	}
	body := map[string]any{
		"token":                installationTokenPrefix + credential.(string),
		"expires_at":           time.Now().Add(time.Hour).UTC().Format(time.RFC3339),
		"permissions":          map[string]string{"contents": "read", "statuses": "write", "pull_requests": "write"},
		"repository_selection": "all",
	}
	if len(scope.Repositories) > 0 {
		scoped := []map[string]any{}
		for _, short := range scope.Repositories {
			found := false
			for _, name := range a.sortedRepos(false) {
				if _, repoShort, _ := strings.Cut(name, "/"); strings.EqualFold(repoShort, short) {
					scoped = append(scoped, repositoryJSON(name))
					found = true
				}
			}
			if !found {
				writeErr(w, http.StatusUnprocessableEntity, "There is at least one repository that does not exist or is not accessible to the parent installation.")
				return
			}
		}
		body["repository_selection"] = "selected"
		body["repositories"] = scoped
	}
	writeJSON(w, http.StatusCreated, body)
}

func (a *Account) installationRepositories(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if !a.Installed {
		writeErr(w, http.StatusForbidden, "Resource not accessible by integration")
		return
	}
	names := a.sortedRepos(false)
	if a.PersonalApp {
		token := a.liveToken(r)
		if token == nil {
			writeErr(w, http.StatusUnauthorized, "Bad credentials")
			return
		}
		names = slices.DeleteFunc(names, func(name string) bool { return !slices.Contains(token.RepositoryIDs, RepositoryID(name)) })
	}
	out := []map[string]any{}
	for _, name := range page(w, r, names) {
		repo := repositoryJSON(name)
		if a.PersonalApp {
			repo["owner"] = a.personalOwner()
		}
		out = append(out, repo)
	}
	writeJSON(w, http.StatusOK, map[string]any{"total_count": len(names), "repositories": out})
}

// AppInstalled seeds the IaC GitHub App as installed on the account.
func AppInstalled() any { return Account{Installed: true} }

// HiddenFromUser seeds a repository the installation covers but the user who connects it cannot access.
func HiddenFromUser(repo string) any { return Account{HiddenFromUser: map[string]bool{repo: true}} }

// InstallationIDString is InstallationID as Infisical stores it.
func InstallationIDString(credential string) string {
	return strconv.FormatInt(InstallationID(credential), 10)
}
