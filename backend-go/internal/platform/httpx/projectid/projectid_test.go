package projectid

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

const (
	projectA = "11111111-1111-4111-8111-111111111111"
	projectB = "22222222-2222-4222-8222-222222222222"
	foreign  = "99999999-9999-4999-8999-999999999999"
)

var orgID = uuid.MustParse("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")

// resolver owns projectA and projectB; projectA is the default/active one.
type resolver struct {
	lookups  []string
	noActive bool
	err      error
}

func (f *resolver) owns(projectID, org string) (bool, error) {
	f.lookups = append(f.lookups, projectID)
	return org == orgID.String() && (projectID == projectA || projectID == projectB), f.err
}
func (f *resolver) IsCertManagerProject(_ context.Context, projectID, org string) (bool, error) {
	return f.owns(projectID, org)
}
func (f *resolver) IsSecretScanningProject(_ context.Context, projectID, org string) (bool, error) {
	return f.owns(projectID, org)
}
func (f *resolver) Resolve(context.Context, string) (string, error) { return projectA, f.err }
func (f *resolver) FindActiveProjectID(context.Context, string) (string, error) {
	if f.noActive {
		return "", f.err
	}
	return projectA, f.err
}

type result struct {
	status  int
	message string
	project string
	body    string
	served  bool
}

type request struct {
	method, target, body, cookie string
	anonymous                    bool
}

// serve runs mw on a route with a {projectId} path parameter and reports what the handler saw.
func serve(mw func(http.Handler) http.Handler, read func(context.Context) string, in request, pattern string) result {
	var res result
	mux := chi.NewRouter()
	mux.With(mw).HandleFunc(pattern, func(_ http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		res.served, res.project, res.body = true, read(r.Context()), string(body)
	})
	if in.method == "" {
		in.method = http.MethodGet
	}
	req := httptest.NewRequestWithContext(context.Background(), in.method, in.target, strings.NewReader(in.body))
	if !in.anonymous {
		req = req.WithContext(auth.WithIdentity(req.Context(), &auth.Identity{OrgID: orgID}))
	}
	if in.cookie != "" {
		req.Header.Set("Cookie", in.cookie)
	}
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	return res
}

func capture(res *result) WriteError {
	return func(_ http.ResponseWriter, _ *http.Request, err error) {
		var domainErr *errutil.Error
		if errors.As(err, &domainErr) {
			res.status, res.message = domainErr.Status, domainErr.Message
			return
		}
		res.status, res.message = http.StatusInternalServerError, err.Error()
	}
}

func TestInjectPAM_ResolvesTheOrganizationsProject(t *testing.T) {
	var failure result
	mw := InjectPAM(&resolver{}, capture(&failure))
	res := serve(mw, PAM, request{target: "/api/v1/pam/accounts"}, "/api/v1/pam/accounts")
	require.True(t, res.served)
	require.Equal(t, projectA, res.project)

	res = serve(mw, PAM, request{target: "/api/v1/pam/accounts", anonymous: true}, "/api/v1/pam/accounts")
	require.True(t, res.served)
	require.Empty(t, res.project)

	res = serve(InjectPAM(&resolver{err: errors.New("db down")}, capture(&failure)), PAM, request{target: "/x"}, "/x")
	require.False(t, res.served)
	require.Equal(t, http.StatusInternalServerError, failure.status)
}

func TestInjectCertManager_PrefersQueryThenBodyThenPath(t *testing.T) {
	var failure result
	mw := InjectCertManager(&resolver{}, capture(&failure))
	const pattern = "/api/v1/cert-manager/projects/{projectId}/cas"
	target := "/api/v1/cert-manager/projects/" + projectA + "/cas"

	res := serve(mw, CertManager, request{method: "POST", target: target + "?projectId=" + projectB, body: `{"projectId":"` + projectA + `"}`}, pattern)
	require.Equal(t, projectB, res.project)

	body := `{"projectId":"` + projectB + `","name":"ca"}`
	res = serve(mw, CertManager, request{method: "POST", target: target, body: body}, pattern)
	require.Equal(t, projectB, res.project)
	require.Equal(t, body, res.body, "the handler still reads the whole body")

	res = serve(mw, CertManager, request{target: target}, pattern)
	require.Equal(t, projectA, res.project)

	res = serve(mw, CertManager, request{target: "/ws/" + projectB}, "/ws/{workspaceId}")
	require.Equal(t, projectB, res.project)
}

func TestInjectCertManager_RejectsANamedProjectThatIsMalformedOrForeign(t *testing.T) {
	for _, named := range []string{"not-a-uuid", foreign} {
		var failure result
		fake := &resolver{}
		res := serve(InjectCertManager(fake, capture(&failure)), CertManager, request{target: "/pki/ca?projectId=" + named}, "/pki/ca")
		require.False(t, res.served)
		require.Equal(t, http.StatusBadRequest, failure.status)
		require.Equal(t, "Invalid Certificate Manager project.", failure.message)
		if named == "not-a-uuid" {
			require.Empty(t, fake.lookups, "a malformed id is rejected without a lookup")
		}
	}
}

func TestInjectCertManager_UsesAValidCookieElseTheDefaultProject(t *testing.T) {
	var failure result
	mw := InjectCertManager(&resolver{}, capture(&failure))
	cookie := func(value string) string { return "infisical-cm-active-project-" + orgID.String() + "=" + value }

	require.Equal(t, projectB, serve(mw, CertManager, request{target: "/pki/ca", cookie: cookie(projectB)}, "/pki/ca").project)
	require.Equal(t, projectA, serve(mw, CertManager, request{target: "/pki/ca", cookie: cookie(foreign)}, "/pki/ca").project, "a stale cookie is ignored")
	require.Equal(t, projectA, serve(mw, CertManager, request{target: "/pki/ca", cookie: cookie("junk")}, "/pki/ca").project)
	require.Equal(t, projectA, serve(mw, CertManager, request{target: "/pki/ca"}, "/pki/ca").project)
	require.Zero(t, failure.status)
}

func TestInjectSecretScanning_ReadsTheProjectOnlyFromTheDeclaredLocation(t *testing.T) {
	var failure result
	const path = "/api/v2/secret-scanning/data-sources"
	inBody := InjectSecretScanning(&resolver{}, InBody, capture(&failure))
	inQuery := InjectSecretScanning(&resolver{}, InQuery, capture(&failure))

	res := serve(inBody, SecretScanning, request{method: "POST", target: path + "?projectId=" + projectB, body: `{"name":"x"}`}, path)
	require.Equal(t, projectA, res.project, "an undeclared query parameter cannot redirect a body-addressed create")

	res = serve(inBody, SecretScanning, request{method: "POST", target: path, body: `{"projectId":" ` + projectB + ` "}`}, path)
	require.Equal(t, projectB, res.project)

	res = serve(inQuery, SecretScanning, request{target: path + "?projectId=" + projectB}, path)
	require.Equal(t, projectB, res.project)
	require.Zero(t, failure.status)
}

func TestInjectSecretScanning_RejectsAForeignProjectWith404(t *testing.T) {
	var failure result
	res := serve(InjectSecretScanning(&resolver{}, InQuery, capture(&failure)), SecretScanning, request{target: "/f?projectId=" + foreign}, "/f")
	require.False(t, res.served)
	require.Equal(t, http.StatusNotFound, failure.status)
	require.Equal(t, "Secret Scanning project with ID '"+foreign+"' not found in this organization", failure.message)
}

func TestInjectSecretScanning_FallsBackToCookieThenActiveProjectAndNeverCreatesOne(t *testing.T) {
	var failure result
	mw := InjectSecretScanning(&resolver{}, InQuery, capture(&failure))
	cookie := func(value string) string { return "infisical-ss-active-project-" + orgID.String() + "=" + value }

	require.Equal(t, projectB, serve(mw, SecretScanning, request{target: "/f", cookie: cookie(projectB)}, "/f").project)
	require.Equal(t, projectA, serve(mw, SecretScanning, request{target: "/f", cookie: cookie(foreign)}, "/f").project)
	require.Equal(t, projectA, serve(mw, SecretScanning, request{target: "/f?projectId=%20"}, "/f").project)

	res := serve(InjectSecretScanning(&resolver{noActive: true}, InQuery, capture(&failure)), SecretScanning, request{target: "/f"}, "/f")
	require.False(t, res.served)
	require.Equal(t, http.StatusBadRequest, failure.status)
	require.Equal(t, "This organization has no Secret Scanning project yet. Open Secret Scanning in Infisical to set it up, or pass a projectId.", failure.message)

	res = serve(mw, SecretScanning, request{target: "/f", anonymous: true}, "/f")
	require.True(t, res.served)
	require.Empty(t, res.project)
}
