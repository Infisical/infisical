package github

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"reflect"
	"strings"
	"testing"

	"golang.org/x/crypto/nacl/box"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/provider"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/providertest"
	"github.com/infisical/api/internal/platform/errutil"
)

var pub, priv, _ = box.GenerateKey(rand.Reader)

type fixture struct {
	existing []string
	fail     func(c providertest.Call) *providertest.Reply
}

func newAPI(t *testing.T, f fixture) *providertest.API {
	return providertest.New(t, func(c providertest.Call) providertest.Reply {
		if f.fail != nil {
			if r := f.fail(c); r != nil {
				return *r
			}
		}
		switch {
		case c.Method == http.MethodGet && strings.HasSuffix(c.URL, "/public-key"):
			return providertest.Reply{Body: map[string]any{"key_id": "key-1", "key": base64.StdEncoding.EncodeToString(pub[:])}}
		case c.Method == http.MethodGet:
			var secrets []map[string]any
			for _, n := range f.existing {
				secrets = append(secrets, map[string]any{"name": n})
			}
			return providertest.Reply{Body: map[string]any{"secrets": secrets}}
		}
		return providertest.Reply{Status: http.StatusNoContent}
	})
}

func repoConfig(st secretType) config {
	return config{Scope: scopeRepository, Owner: "acme", Repo: "app", SecretType: st}
}

func orgConfig(st secretType) config {
	return config{Scope: scopeOrganization, Org: "acme", Visibility: visibilityAll, SecretType: st}
}

func makeSync(c config, creds map[string]any, opts provider.Options) *provider.Sync {
	if creds == nil {
		creds = map[string]any{"personalAccessToken": "token", "instanceType": "cloud"}
	}
	rawConfig, _ := json.Marshal(c)
	rawCreds, _ := json.Marshal(creds)
	return &provider.Sync{Environment: "dev", DestinationConfig: rawConfig, Options: opts,
		Connection: provider.Connection{App: "github", Method: "pat", Credentials: rawCreds}}
}

func payload(keys ...string) provider.FlatPayload {
	p := provider.FlatPayload{}
	for _, k := range keys {
		p[k] = provider.SecretEntry{Value: "value-of-" + k}
	}
	return p
}

func syncErr(t *testing.T, err error) *provider.Error {
	t.Helper()
	var e *provider.Error
	if !errors.As(err, &e) {
		t.Fatalf("want *provider.Error, got %v", err)
	}
	return e
}

func TestSecretsBasePath(t *testing.T) {
	cases := []struct {
		c    config
		want string
	}{
		{repoConfig(""), "/repos/acme/app/actions/secrets"},
		{config{Scope: scopeRepositoryEnvironment, Owner: "acme", Repo: "app", Env: "prod"}, "/repos/acme/app/environments/prod/secrets"},
		{orgConfig(secretTypeCodespaces), "/orgs/acme/codespaces/secrets"},
		{config{Scope: scopeRepository, Owner: "a b", Repo: "c/d", SecretType: secretTypeDependabot}, "/repos/a%20b/c%2Fd/dependabot/secrets"},
	}
	for _, tc := range cases {
		got, err := secretsBasePath(&tc.c)
		if err != nil || got != tc.want {
			t.Errorf("secretsBasePath(%+v) = %q, %v; want %q", tc.c, got, err, tc.want)
		}
	}
	_, err := secretsBasePath(&config{Scope: scopeRepositoryEnvironment, Owner: "a", Repo: "b", Env: "c", SecretType: secretTypeDependabot})
	if e := syncErr(t, err); !e.Permanent || !strings.Contains(e.Message, "Dependabot secrets cannot be synced to a repository environment") {
		t.Fatalf("got %+v", e)
	}
}

func TestSyncWritesSealedSecretsAndFetchesKeyOnce(t *testing.T) {
	api := newAPI(t, fixture{})
	err := destination{}.Sync(context.Background(), api.Deps(), makeSync(repoConfig(secretTypeDependabot), nil, provider.Options{}), payload("DB_URL", "API_KEY"))
	if err != nil {
		t.Fatal(err)
	}
	gets := api.URLs(http.MethodGet)
	if len(gets) != 2 || gets[1] != "https://api.github.com/repos/acme/app/dependabot/secrets/public-key" {
		t.Fatalf("GETs = %v", gets)
	}
	puts := api.Calls(http.MethodPut)
	if got := api.URLs(http.MethodPut); !reflect.DeepEqual(got, []string{
		"https://api.github.com/repos/acme/app/dependabot/secrets/API_KEY",
		"https://api.github.com/repos/acme/app/dependabot/secrets/DB_URL",
	}) {
		t.Fatalf("PUT URLs = %v", got)
	}
	if puts[1].Body["secret_name"] != "DB_URL" || puts[1].Body["key_id"] != "key-1" {
		t.Fatalf("PUT body = %v", puts[1].Body)
	}
	sealed, _ := base64.StdEncoding.DecodeString(puts[1].Body["encrypted_value"].(string))
	opened, ok := box.OpenAnonymous(nil, sealed, pub, priv)
	if !ok || string(opened) != "value-of-DB_URL" {
		t.Fatalf("decrypted %q ok=%v", opened, ok)
	}
	if h := puts[0].Header.Get("Authorization"); h != "Bearer token" {
		t.Fatalf("auth header %q", h)
	}
}

func TestSyncSendsOrganizationVisibility(t *testing.T) {
	api := newAPI(t, fixture{})
	c := orgConfig(secretTypeCodespaces)
	c.Visibility, c.SelectedRepositoryIDs = visibilitySelected, []int64{11, 22}
	if err := (destination{}).Sync(context.Background(), api.Deps(), makeSync(c, nil, provider.Options{}), payload("TOKEN")); err != nil {
		t.Fatal(err)
	}
	put := api.Calls(http.MethodPut)[0]
	if put.URL != "https://api.github.com/orgs/acme/codespaces/secrets/TOKEN" || put.Body["visibility"] != "selected" ||
		fmt.Sprint(put.Body["selected_repository_ids"]) != "[11 22]" {
		t.Fatalf("PUT = %s %v", put.URL, put.Body)
	}
}

func TestSyncDeletesOnlyStaleSecretsMatchingSchema(t *testing.T) {
	api := newAPI(t, fixture{existing: []string{"INFISICAL_A", "INFISICAL_STALE", "SOMEONE_ELSES"}})
	s := makeSync(repoConfig(secretTypeCodespaces), nil, provider.Options{KeySchema: "INFISICAL_{{secretKey}}"})
	if err := (destination{}).Sync(context.Background(), api.Deps(), s, payload("INFISICAL_A")); err != nil {
		t.Fatal(err)
	}
	if got := api.URLs(http.MethodDelete); !reflect.DeepEqual(got, []string{"https://api.github.com/repos/acme/app/codespaces/secrets/INFISICAL_STALE"}) {
		t.Fatalf("DELETEs = %v", got)
	}
}

func TestSyncTreatsAlreadyDeletedSecretAsDeleted(t *testing.T) {
	api := newAPI(t, fixture{existing: []string{"GONE", "STALE"}, fail: func(c providertest.Call) *providertest.Reply {
		if c.Method == http.MethodDelete && strings.HasSuffix(c.URL, "/GONE") {
			return &providertest.Reply{Status: 404, Body: map[string]any{"message": "Not Found"}}
		}
		return nil
	}})
	if err := (destination{}).Sync(context.Background(), api.Deps(), makeSync(repoConfig(secretTypeDependabot), nil, provider.Options{}), payload("A")); err != nil {
		t.Fatal(err)
	}
	if got := len(api.Calls(http.MethodDelete)); got != 2 {
		t.Fatalf("DELETEs = %d", got)
	}
}

func TestSyncDeletesNothingWhenDeletionDisabled(t *testing.T) {
	api := newAPI(t, fixture{existing: []string{"STALE"}})
	s := makeSync(repoConfig(secretTypeDependabot), nil, provider.Options{DisableSecretDeletion: true})
	if err := (destination{}).Sync(context.Background(), api.Deps(), s, payload("A")); err != nil {
		t.Fatal(err)
	}
	if got := api.Calls(http.MethodDelete); len(got) != 0 {
		t.Fatalf("DELETEs = %v", got)
	}
}

func TestSyncRefusesCodespacesOnServerBeforeCallingGitHub(t *testing.T) {
	api := newAPI(t, fixture{})
	s := makeSync(repoConfig(secretTypeCodespaces), map[string]any{"personalAccessToken": "t", "instanceType": "server", "host": "github.example.com"}, provider.Options{})
	err := destination{}.Sync(context.Background(), api.Deps(), s, payload("A"))
	if e := syncErr(t, err); !e.Permanent || !strings.Contains(e.Message, "not available on GitHub Enterprise Server") {
		t.Fatalf("got %+v", e)
	}
	if len(api.Calls("")) != 0 {
		t.Fatal("called GitHub")
	}
}

func TestSyncUsesServerHostForDependabot(t *testing.T) {
	api := newAPI(t, fixture{})
	s := makeSync(repoConfig(secretTypeDependabot), map[string]any{"personalAccessToken": "t", "instanceType": "server", "host": "github.example.com"}, provider.Options{})
	if err := (destination{}).Sync(context.Background(), api.Deps(), s, payload("A")); err != nil {
		t.Fatal(err)
	}
	if got := api.URLs(http.MethodPut)[0]; got != "https://github.example.com/api/v3/repos/acme/app/dependabot/secrets/A" {
		t.Fatalf("PUT %s", got)
	}
}

func TestSyncEnforcesPerTypeLimit(t *testing.T) {
	cases := []struct {
		c       config
		count   int
		message string
	}{
		{orgConfig(secretTypeCodespaces), 101, "more than 100 Codespaces secrets at the organization level"},
		{repoConfig(secretTypeDependabot), 101, "more than 100 Dependabot secrets at the repository level"},
		{orgConfig(secretTypeActions), 1001, "more than 1,000 Actions secrets at the organization level"},
	}
	for _, tc := range cases {
		api := newAPI(t, fixture{})
		keys := make([]string, tc.count)
		for i := range keys {
			keys[i] = fmt.Sprintf("KEY_%d", i)
		}
		err := destination{}.Sync(context.Background(), api.Deps(), makeSync(tc.c, nil, provider.Options{}), payload(keys...))
		if e := syncErr(t, err); !e.Permanent || !strings.Contains(e.Message, tc.message) {
			t.Errorf("got %+v, want %q", e, tc.message)
		}
		if len(api.Calls("")) != 0 {
			t.Error("called GitHub")
		}
	}
}

func TestSyncRefusesInvalidNamesBeforeCallingGitHub(t *testing.T) {
	for _, key := range []string{"BAD NAME", "BAD-NAME", "1LEADING", "GITHUB_TOKEN"} {
		api := newAPI(t, fixture{})
		err := destination{}.Sync(context.Background(), api.Deps(), makeSync(repoConfig(secretTypeDependabot), nil, provider.Options{}), payload(key, "VALID_NAME"))
		e := syncErr(t, err)
		want := secretNameRule + ` Rename the secrets that failed this check: "` + key + `".`
		if !e.Permanent || e.SecretKey != key || e.Message != want {
			t.Errorf("%s: got %+v", key, e)
		}
		if len(api.Calls("")) != 0 {
			t.Error("called GitHub")
		}
	}

	err := destination{}.Sync(context.Background(), nil, makeSync(repoConfig(secretTypeDependabot), nil, provider.Options{}), payload("github_token", "VALID_NAME"))
	if e := syncErr(t, err); e.SecretKey != "GITHUB_TOKEN" || !strings.Contains(e.Message, `"GITHUB_TOKEN"`) {
		t.Fatalf("got %+v", e)
	}
	err = destination{}.Sync(context.Background(), nil, makeSync(repoConfig(secretTypeDependabot), nil, provider.Options{}), payload("BAD NAME", "1LEADING", "VALID_NAME"))
	if e := syncErr(t, err); !strings.Contains(e.Message, `"1LEADING", "BAD NAME".`) || strings.Contains(e.Message, "VALID_NAME") {
		t.Fatalf("got %+v", e)
	}
}

func TestSyncAcceptsNamesContainingGitHubOrLeadingUnderscore(t *testing.T) {
	api := newAPI(t, fixture{})
	if err := (destination{}).Sync(context.Background(), api.Deps(), makeSync(repoConfig(secretTypeDependabot), nil, provider.Options{}), payload("MY_GITHUB_TOKEN", "_TOKEN")); err != nil {
		t.Fatal(err)
	}
	if got := len(api.Calls(http.MethodPut)); got != 2 {
		t.Fatalf("PUTs = %d", got)
	}
}

func forbidden(method string, body map[string]any, header http.Header) func(c providertest.Call) *providertest.Reply {
	return func(c providertest.Call) *providertest.Reply {
		if c.Method == method && !strings.HasSuffix(c.URL, "/public-key") {
			return &providertest.Reply{Status: 403, Body: body, Header: header}
		}
		return nil
	}
}

func TestPermissionErrors(t *testing.T) {
	denied := map[string]any{"message": "Resource not accessible by integration"}
	cases := []struct {
		name  string
		c     config
		fail  func(c providertest.Call) *providertest.Reply
		creds map[string]any
		want  string
	}{
		{"token 403", repoConfig(secretTypeDependabot), forbidden(http.MethodGet, denied, nil), nil,
			"Resource not accessible by integration. Grant read and write access to the 'Dependabot secrets' permission."},
		{"fallback", orgConfig(secretTypeCodespaces), forbidden(http.MethodGet, map[string]any{}, nil), nil,
			"GitHub refused this request. Grant read and write access to the 'Organization codespaces secrets' permission."},
		{"environment", config{Scope: scopeRepositoryEnvironment, Owner: "acme", Repo: "app", Env: "prod"}, forbidden(http.MethodGet, denied, nil), nil,
			"Resource not accessible by integration. Grant read and write access to the 'Secrets' and 'Environments' permissions."},
		{"write refused", repoConfig(secretTypeCodespaces), forbidden(http.MethodPut, denied, nil), nil,
			"Resource not accessible by integration. Grant read and write access to the 'Codespaces secrets' permission."},
	}
	for _, tc := range cases {
		api := newAPI(t, fixture{fail: tc.fail})
		err := destination{}.Sync(context.Background(), api.Deps(), makeSync(tc.c, tc.creds, provider.Options{}), payload("A"))
		e := syncErr(t, err)
		if !e.Permanent || e.Message != tc.want || e.SecretKey != "" {
			t.Errorf("%s: got %+v", tc.name, e)
		}
	}
}

func TestAppInstallationLinkUsesOrganizationName(t *testing.T) {
	api := newAPI(t, fixture{fail: forbidden(http.MethodGet, map[string]any{"message": "nope"}, nil)})
	s := makeSync(orgConfig(secretTypeActions), map[string]any{"installationId": "42"}, provider.Options{})
	s.Connection.Method = "github-app"
	deps := api.Deps()
	deps.GitHubAppToken = func(context.Context, provider.Connection) (string, string, error) {
		return "https://api.github.com", "app-token", nil
	}
	err := destination{}.Sync(context.Background(), deps, s, payload("A"))
	want := "nope. Grant read and write access to the 'Secrets' permission. GitHub App installation: https://github.com/settings/installations/42 (personal) or https://github.com/organizations/acme/settings/installations/42 (organization)"
	if e := syncErr(t, err); e.Message != want {
		t.Fatalf("got %q", e.Message)
	}
}

func TestNotFoundReportsMissingTarget(t *testing.T) {
	api := newAPI(t, fixture{fail: func(c providertest.Call) *providertest.Reply {
		return &providertest.Reply{Status: 404, Body: map[string]any{"message": "Not Found"}}
	}})
	err := destination{}.Sync(context.Background(), api.Deps(), makeSync(repoConfig(secretTypeDependabot), nil, provider.Options{}), payload("A"))
	want := "GitHub could not find the Dependabot secrets for repository 'acme/app'. Check that the repository exists and that the GitHub connection has the permissions to access it."
	if e := syncErr(t, err); e.Message != want || !e.Permanent {
		t.Fatalf("got %+v", e)
	}
}

func TestOtherWriteFailuresAreRetryableAgainstTheSecret(t *testing.T) {
	api := newAPI(t, fixture{fail: func(c providertest.Call) *providertest.Reply {
		if c.Method == http.MethodPut {
			return &providertest.Reply{Status: 500}
		}
		return nil
	}})
	err := destination{}.Sync(context.Background(), api.Deps(), makeSync(repoConfig(secretTypeDependabot), nil, provider.Options{}), payload("A"))
	if e := syncErr(t, err); e.Permanent || e.SecretKey != "A" {
		t.Fatalf("got %+v", e)
	}
}

func TestRateLimitsStayRetryable(t *testing.T) {
	for _, reply := range []providertest.Reply{
		{Status: 403, Header: http.Header{"X-Ratelimit-Remaining": {"0"}}, Body: map[string]any{}},
		{Status: 403, Header: http.Header{"Retry-After": {"60"}}, Body: map[string]any{}},
		{Status: 403, Body: map[string]any{"message": "You have exceeded a secondary rate limit"}},
	} {
		api := newAPI(t, fixture{fail: func(providertest.Call) *providertest.Reply { return &reply }})
		err := destination{}.Sync(context.Background(), api.Deps(), makeSync(repoConfig(secretTypeDependabot), nil, provider.Options{}), payload("A"))
		var apiErr *provider.APIError
		var e *provider.Error
		if !errors.As(err, &apiErr) || errors.As(err, &e) {
			t.Errorf("want raw APIError, got %v", err)
		}
	}
}

func TestRemoveDeletesOnlySyncedSecrets(t *testing.T) {
	api := newAPI(t, fixture{existing: []string{"A", "GONE", "OTHER"}, fail: func(c providertest.Call) *providertest.Reply {
		if c.Method == http.MethodDelete && strings.HasSuffix(c.URL, "/GONE") {
			return &providertest.Reply{Status: 404}
		}
		return nil
	}})
	if err := (destination{}).Remove(context.Background(), api.Deps(), makeSync(repoConfig(secretTypeDependabot), nil, provider.Options{}), payload("a", "gone")); err != nil {
		t.Fatal(err)
	}
	if got := api.URLs(http.MethodDelete); !reflect.DeepEqual(got, []string{
		"https://api.github.com/repos/acme/app/dependabot/secrets/A",
		"https://api.github.com/repos/acme/app/dependabot/secrets/GONE",
	}) {
		t.Fatalf("DELETEs = %v", got)
	}
}

func TestGetIsNotSupported(t *testing.T) {
	_, err := destination{}.Get(context.Background(), nil, nil)
	if err == nil || err.Error() != "GitHub does not support importing secrets." {
		t.Fatalf("got %v", err)
	}
}

func TestCheckConfig(t *testing.T) {
	reveals := 0
	reveal := func(server bool) func(context.Context) (provider.Connection, error) {
		return func(context.Context) (provider.Connection, error) {
			reveals++
			kind := "cloud"
			if server {
				kind = "server"
			}
			return provider.Connection{Credentials: json.RawMessage(`{"instanceType":"` + kind + `"}`)}, nil
		}
	}
	dependabot, _ := json.Marshal(repoConfig(secretTypeDependabot))
	if err := checkConfig(context.Background(), dependabot, reveal(true)); err != nil || reveals != 0 {
		t.Fatalf("err=%v reveals=%d", err, reveals)
	}
	codespaces, _ := json.Marshal(repoConfig(secretTypeCodespaces))
	err := checkConfig(context.Background(), codespaces, reveal(true))
	var e *errutil.Error
	if !errors.As(err, &e) || e.Status != 400 || e.Message != codespacesOnServerMessage {
		t.Fatalf("got %v", err)
	}
	if err := checkConfig(context.Background(), codespaces, reveal(false)); err != nil {
		t.Fatal(err)
	}
}

func TestParseConfig(t *testing.T) {
	out, err := parseConfig(json.RawMessage(`{"scope":"repository-environment","owner":"acme","repo":"app","env":"prod"}`))
	if err != nil || !strings.Contains(string(out), `"secretType":"actions"`) {
		t.Fatalf("out=%s err=%v", out, err)
	}
	for _, st := range []string{"dependabot", "codespaces"} {
		if _, err := parseConfig(json.RawMessage(`{"scope":"repository","owner":"acme","repo":"app","secretType":"` + st + `"}`)); err != nil {
			t.Errorf("repo %s: %v", st, err)
		}
		if _, err := parseConfig(json.RawMessage(`{"scope":"organization","org":"acme","visibility":"selected","selectedRepositoryIds":[1],"secretType":"` + st + `"}`)); err != nil {
			t.Errorf("org %s: %v", st, err)
		}
		_, err := parseConfig(json.RawMessage(`{"scope":"repository-environment","owner":"acme","repo":"app","env":"prod","secretType":"` + st + `"}`))
		var v *errutil.ValidationError
		if !errors.As(err, &v) || len(v.Issues) != 1 || v.Issues[0].Message != "Repository environment scope is only available for Actions secrets" {
			t.Errorf("env %s: %v", st, err)
		}
	}
	rejected := []string{
		`{"scope":"repository","owner":"acme","repo":"app","secretType":"user"}`,
		`{"scope":"user","owner":"acme","repo":"app"}`,
		`{"scope":"repository","owner":"","repo":"app"}`,
		`{"scope":"organization","org":"acme","visibility":"selected"}`,
		`{"scope":"organization","org":"acme","visibility":"all","selectedRepositoryIds":[1]}`,
	}
	for _, raw := range rejected {
		if _, err := parseConfig(json.RawMessage(raw)); err == nil {
			t.Errorf("accepted %s", raw)
		}
	}
}
