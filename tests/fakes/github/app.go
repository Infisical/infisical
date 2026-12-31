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
)

// What the instance boots with as its Radar GitHub App, which secret scanning acts as.
const (
	RadarAppID            = "535353"
	RadarAppSlug          = "infisical-radar-harness"
	RadarAppWebhookSecret = "harness-radar-webhook-secret"
	RadarAppPrivateKeyPEM = `-----BEGIN PRIVATE KEY-----
MIIEvwIBADANBgkqhkiG9w0BAQEFAASCBKkwggSlAgEAAoIBAQDPMJKRoraQaOAt
QUIy56j+6bCfXQgtBWlEw6Bf17gUTDvRVXhC1eXxYaT0gObKbm5U8AxYtp7UasLA
tbXdiZfYYlESc60+Zb/o6vyw6XAN5RtA7jSnR+3hpxIdLh8cFRquVKU6BoMpxkXn
cyPTQiX+tXBecI5e+m9vzVWXkCSV2czD2QrO6grrkC3aQF7NFo3sh4kCss+ME6Y2
RYjGBKuNY6dtmdeHRmgghebDWKfDakfYnhn520LJAySBh+pFqG7ENYt2s9V/O5bm
CpPq9+ptHWmi3zjy6hFq1J7N7zKFh0IO9V+8O2MwwY8xntv9eCbAn0ziWYiYDlHU
jArHroI3AgMBAAECggEAY80ZZPaUazZhedsb+KpXYMcPkYw+InWfUgTLjS87l+dq
zviVL9iZ5S5sR2yJ/0u3cMmaoOcC1f5BJpPA8WBUWOJu++zlsA9SJG+A3fTsSX0p
Jhs4GLYQs6gHFTBAwwW1bvEOD8fQSYCc7pKrWJld9PXQFWWxZrXKlPe7OYEw5k7/
XxeTEpVNNlPXHEQWfyxC5bW6fMnOUXAoMRXjDjW8xUO0dAEMj1GPJP5KNmhkKzCm
oZsaXlwDuMBUTGZl6ybQqSo81TCdKWe80IHNOJiQpEKoxkynfdnwwCRM0KoU/MK1
eT6OHFWXldffXY4j+hLG2nBbKZbeQdxQJLDFYUT0wQKBgQD67KHQzfNgEfwzcoEV
m1BGPKsCJ3mjif4Qiw4bmKYtbpXreYkls0vGSUsTK4EkhzSAiThxgNyxWirszqTu
8amzsR17mESN3RO+V23fMgLcWEFZQeEHVyycntd2CN6flbrX67vEBi36aG1noWGw
HTbjx4dH0u2WdwuJ0JQ4e5tedwKBgQDTYXfp3KFwlUwBDddfYzowwQL96/ZzjQe1
X9j605WF2kJzRpPsda/FYjNDTUeTOvA42NlC2cKaVLISH0t+Ehi5Bei1HBDw3w/N
0X0u3L7buU15EzFCkrTwysviFb3PCEZkvslU2CzE0OmuX7RWiJMX+bqM8vUlJJxg
XJyvGSQqQQKBgQCBZHLRHNLKkJuv3/UGsk+D2JcKhlaoaWk1GK/OtTnEJclzYvnB
EiMZ/gOTwBRZRMtjGN+dUCj935RRBwJwIPg0rDma2VtImF8tASKsPLrS60PPhjRH
N8HOhe5vdIVwX6K441uw6src3OrFzKd2TKpYbTSqae+QbpTpnUBBnCPzYwKBgQCp
ETJaCK/PXnpV9X4nuzPVvurnsY2DSm+58BmaNRVI5BN2JCM4Y8DcvPiHgg4XgnKU
5UyQnZ961PdAa2t0QIEpq8I+6V3bam43jrDzhHfbQlDm4CTsPG8gkPOVtxIDv3ie
J8Lca7MTEI13fPC+raoI6SL+jWzp8mho4mon2pIEgQKBgQDWUTulLrXk2y0RR9TM
2sjNXNUNUDfgAIYv92EUqaVCxyPAVDhm8SWtJJJ9xrgD9b3zZ4TuEpbaj9faYvQl
dHZ9qaKl8cpb5r1yxkHS+0qFiE4Nt8/N6M5PcHLjGXIP7wVmFyjN4XqbZckY7O3Q
9yikWs2tL3lJaK8Gv9QhE5v9Xg==
-----END PRIVATE KEY-----
`
)

// app is a GitHub App the instance acts as. An installation token starts with the prefix of the
// app it was minted for, since what a token may do depends on the app's permissions.
type app struct {
	id          string
	publicKey   func() *rsa.PublicKey
	tokenPrefix string
	permissions map[string]string
	installed   func(*Account) bool
	// Mixed into the installation id, so two apps on one account have different ones.
	salt string
}

var (
	iacApp = &app{
		id:          IacAppID,
		publicKey:   publicKeyOf(IacAppPrivateKeyPEM),
		tokenPrefix: "ghs_",
		permissions: map[string]string{"contents": "read", "statuses": "write", "pull_requests": "write"},
		installed:   func(a *Account) bool { return a.Installed },
	}
	radarApp = &app{
		id:          RadarAppID,
		publicKey:   publicKeyOf(RadarAppPrivateKeyPEM),
		tokenPrefix: "ghs_radar_",
		permissions: map[string]string{"checks": "write", "contents": "read", "metadata": "read", "pull_requests": "read"},
		installed:   func(a *Account) bool { return a.RadarInstalled },
		salt:        "radar/",
	}
	// Ordered so that a token matches its own app's prefix before the shorter one it also starts with.
	apps = []*app{radarApp, iacApp}
)

func (p *app) installationID(credential string) int64 {
	h := fnv.New64a()
	_, _ = h.Write([]byte(p.salt + credential))
	return int64(h.Sum64() >> 12)
}

type installation struct {
	app        *app
	credential string
}

// Installation id to the installation. Learned when the account's user lists their installations,
// which Infisical does before it stores an installation id.
var installations sync.Map

func learnInstallations(credential string) {
	for _, p := range apps {
		installations.Store(strconv.FormatInt(p.installationID(credential), 10), installation{app: p, credential: credential})
	}
}

// InstallationID is the id of the IaC GitHub App's installation on the account a credential addresses.
func InstallationID(credential string) int64 { return iacApp.installationID(credential) }

// RadarInstallationID is the id of the Radar GitHub App's installation on the account a credential addresses.
func RadarInstallationID(credential string) int64 { return radarApp.installationID(credential) }

func installationPath(r *http.Request) string {
	rest, ok := strings.CutPrefix(r.URL.Path, "/app/installations/")
	if !ok {
		return ""
	}
	id, _, _ := strings.Cut(rest, "/")
	return id
}

func publicKeyOf(privateKeyPEM string) func() *rsa.PublicKey {
	return sync.OnceValue(func() *rsa.PublicKey {
		block, _ := pem.Decode([]byte(privateKeyPEM))
		key, err := x509.ParsePKCS8PrivateKey(block.Bytes)
		if err != nil {
			panic(err)
		}
		return &key.(*rsa.PrivateKey).PublicKey
	})
}

// verifyJWT accepts what GitHub does from an app: RS256 under the app's key, issued by the
// app, not expired.
func (p *app) verifyJWT(token string) error {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return errors.New("not a JWT")
	}
	signature, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		return err
	}
	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	if err := rsa.VerifyPKCS1v15(p.publicKey(), crypto.SHA256, digest[:], signature); err != nil {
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
	if strings.Trim(string(claims.Iss), `"`) != p.id {
		return errors.New("issued by another app")
	}
	if time.Now().Unix() >= claims.Exp {
		return errors.New("expired")
	}
	return nil
}

func (a *Account) appRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /user/installations", a.userInstallations)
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
	credential, _ := splitToken(token)
	return credential
}

// splitToken separates an installation token into the account's credential and the app it was
// minted for. The app is nil for a user's token.
func splitToken(token string) (string, *app) {
	for _, p := range apps {
		if credential, ok := strings.CutPrefix(token, p.tokenPrefix); ok {
			return credential, p
		}
	}
	return token, nil
}

// callingApp is the app whose installation token a request carries, nil for a user's token.
func callingApp(r *http.Request) *app {
	_, token, _ := strings.Cut(r.Header.Get("Authorization"), " ")
	_, p := splitToken(token)
	return p
}

func (a *Account) userInstallations(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	list := []map[string]any{}
	for _, p := range apps {
		if p.installed(a) {
			list = append(list, map[string]any{
				"id":      p.installationID(bearer(r)),
				"account": map[string]any{"login": a.Login, "type": "User", "id": 1},
			})
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"total_count": len(list), "installations": list})
}

// installationToken mints a token that addresses the account the installation is on. Scope
// already checked the app's JWT and resolved the installation.
func (a *Account) installationToken(w http.ResponseWriter, r *http.Request) {
	found, _ := installations.Load(r.PathValue("id"))
	target := found.(installation)
	a.mu.Lock()
	defer a.mu.Unlock()
	if !target.app.installed(a) {
		writeErr(w, http.StatusNotFound, "Not Found")
		return
	}
	var scope struct {
		Repositories []string `json:"repositories"`
	}
	if r.ContentLength != 0 {
		if err := json.NewDecoder(r.Body).Decode(&scope); err != nil {
			writeErr(w, http.StatusBadRequest, "Problems parsing JSON")
			return
		}
	}
	body := map[string]any{
		"token":                target.app.tokenPrefix + target.credential,
		"expires_at":           time.Now().Add(time.Hour).UTC().Format(time.RFC3339),
		"permissions":          target.app.permissions,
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
	p := callingApp(r)
	if p == nil {
		p = iacApp
	}
	if !p.installed(a) {
		writeErr(w, http.StatusForbidden, "Resource not accessible by integration")
		return
	}
	names := a.sortedRepos(false)
	out := []map[string]any{}
	for _, name := range page(w, r, names) {
		out = append(out, repositoryJSON(name))
	}
	writeJSON(w, http.StatusOK, map[string]any{"total_count": len(names), "repositories": out})
}

// AppInstalled seeds the IaC GitHub App as installed on the account.
func AppInstalled() any { return Account{Installed: true} }

// RadarInstalled seeds the Radar GitHub App as installed on the account.
func RadarInstalled() any { return Account{RadarInstalled: true} }

// HiddenFromUser seeds a repository the installation covers but the user who connects it cannot access.
func HiddenFromUser(repo string) any { return Account{HiddenFromUser: map[string]bool{repo: true}} }

// InstallationIDString is InstallationID as Infisical stores it.
func InstallationIDString(credential string) string {
	return strconv.FormatInt(InstallationID(credential), 10)
}
