package kubernetes

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"strings"
	"testing"

	"github.com/infisical/api/internal/domain/platform/resourceauth/models"
	"github.com/infisical/api/internal/platform/errutil"
)

var testLogin = models.LoginContext{ResourceID: "res-1", OrgID: "org-1", ResourceName: "edge"}

const testHost = "https://k8s.example.com"

type call struct {
	method, path string
	body         any
	headers      map[string]string
}

// scripted answers each request in turn with a Response or an error.
type scripted struct {
	answers []any
	calls   []call
}

func (s *scripted) target() Target {
	return Target{Name: testHost, Executor: func(_ context.Context, method, path string, body any, headers map[string]string) (*Response, error) {
		s.calls = append(s.calls, call{method, path, body, headers})
		answer := s.answers[len(s.calls)-1]
		if err, ok := answer.(error); ok {
			return nil, err
		}
		res := answer.(Response)
		return &res, nil
	}}
}

func respond(status int, body string) Response { return Response{Status: status, Body: []byte(body)} }

func newClient() *Client {
	return New(slog.New(slog.NewTextHandler(io.Discard, nil)), Options{})
}

func wantError(t *testing.T, err error, status int, name, message string) {
	t.Helper()
	var e *errutil.Error
	if !errors.As(err, &e) || e.Status != status || e.Name != name || e.Message != message {
		t.Fatalf("want %d %s %q, got %v", status, name, message, err)
	}
}

func wantRefusal(t *testing.T, err error, reason models.LoginFailureReason, message string) {
	t.Helper()
	var refusal *models.LoginRefusal
	if !errors.As(err, &refusal) || refusal.Reason != reason || refusal.Message != message {
		t.Fatalf("want %s %q, got %v", reason, message, err)
	}
	if refusal.Details["resourceId"] != "res-1" {
		t.Fatalf("refusal lacks the login context: %+v", refusal.Details)
	}
}

func TestAssertHostAllowed(t *testing.T) {
	c := newClient()
	var looked string
	c.hosts.lookup = func(_ context.Context, host string) ([]net.IP, error) {
		looked = host
		return []net.IP{net.ParseIP("34.120.0.1")}, nil
	}
	if err := c.AssertHostAllowed(t.Context(), "k8s.example.com:6443"); err != nil || looked != "k8s.example.com" {
		t.Fatalf("AssertHostAllowed = %v, looked up %q", err, looked)
	}

	c.hosts.lookup = func(context.Context, string) ([]net.IP, error) { return []net.IP{net.ParseIP("10.0.0.5")}, nil }
	err := c.AssertHostAllowed(t.Context(), "internal.example.com")
	var e *errutil.Error
	if !errors.As(err, &e) || e.Status != 400 ||
		!strings.HasPrefix(e.Message, "Kubernetes host 'internal.example.com' is not an allowed address: ") ||
		!strings.HasSuffix(e.Message, ". Use an address Infisical can reach over the public internet, or use Token or AWS auth for a private cluster.") {
		t.Fatalf("unexpected refusal %v", err)
	}

	if err := c.AssertHostAllowed(t.Context(), "https://169.254.169.254"); err == nil {
		t.Fatal("the metadata address must be refused")
	}

	allowed := New(slog.New(slog.NewTextHandler(io.Discard, nil)), Options{AllowInternalIPConnections: true})
	allowed.hosts.lookup = c.hosts.lookup
	if err := allowed.AssertHostAllowed(t.Context(), "internal.example.com"); err != nil {
		t.Fatalf("ALLOW_INTERNAL_IP_CONNECTIONS should lift the refusal, got %v", err)
	}
}

func TestValidateReachable_OnlyProbesVersionWithoutAReviewer(t *testing.T) {
	s := &scripted{answers: []any{respond(401, `{}`)}}
	if err := newClient().ValidateReachable(t.Context(), ReachabilityCheck{Target: s.target()}); err != nil {
		t.Fatalf("ValidateReachable: %v", err)
	}
	if len(s.calls) != 1 || s.calls[0].method != "get" || s.calls[0].path != "/version" {
		t.Fatalf("unexpected calls %+v", s.calls)
	}
}

func TestValidateReachable_ProbesATokenReviewWithTheReviewer(t *testing.T) {
	s := &scripted{answers: []any{respond(200, `{}`), respond(201, `{"status":{"authenticated":false}}`)}}
	if err := newClient().ValidateReachable(t.Context(), ReachabilityCheck{Target: s.target(), TokenReviewerJwt: "rvw-jwt"}); err != nil {
		t.Fatalf("ValidateReachable: %v", err)
	}
	probe := s.calls[1]
	if probe.method != "post" || probe.path != tokenReviewPath || probe.headers["Authorization"] != "Bearer rvw-jwt" {
		t.Fatalf("unexpected probe %+v", probe)
	}
	raw, _ := json.Marshal(probe.body)
	if string(raw) != `{"apiVersion":"authentication.k8s.io/v1","kind":"TokenReview","spec":{"token":"test-token-for-permission-validation"}}` {
		t.Fatalf("unexpected probe body %s", raw)
	}
}

func TestValidateReachable_GatewayReviewerSendsNoCredential(t *testing.T) {
	s := &scripted{answers: []any{respond(200, `{}`), respond(201, `{}`)}}
	err := newClient().ValidateReachable(t.Context(), ReachabilityCheck{Target: s.target(), TokenReviewerJwt: "rvw-jwt", IsGatewayReviewer: true})
	if err != nil {
		t.Fatalf("ValidateReachable: %v", err)
	}
	if _, sent := s.calls[1].headers["Authorization"]; sent {
		t.Fatal("our reviewer credential must not be sent through a gateway that reviews itself")
	}
}

func TestValidateReachable_VersionFailures(t *testing.T) {
	err := newClient().ValidateReachable(t.Context(), ReachabilityCheck{Target: (&scripted{answers: []any{respond(404, ``)}}).target()})
	wantError(t, err, 400, "BadRequest", testHost+" does not look like a Kubernetes API server: /version returned 404. Verify the host and port.")

	err = newClient().ValidateReachable(t.Context(), ReachabilityCheck{Target: (&scripted{answers: []any{respond(503, ``)}}).target()})
	wantError(t, err, 400, "BadRequest", "Kubernetes API server at "+testHost+" returned 503. Verify the host is correct and healthy.")

	refused := &RequestError{Failure: FailureConnectionRefused, Err: errors.New("connect: connection refused")}
	err = newClient().ValidateReachable(t.Context(), ReachabilityCheck{Target: (&scripted{answers: []any{refused}}).target()})
	wantError(t, err, 400, "KubernetesHostConnectionRefused",
		"Failed to connect to Kubernetes host at "+testHost+": Connection refused. Verify the host URL and ensure the kubernetes host is accessible.")

	err = newClient().ValidateReachable(t.Context(), ReachabilityCheck{Target: (&scripted{answers: []any{errors.New("canceled")}}).target(), IsGatewayReviewer: true})
	wantError(t, err, 400, "BadRequest", "The selected gateway could not review the token with its own service account. Gateway as Reviewer requires that gateway to run as a pod inside the cluster with the system:auth-delegator ClusterRole. Use the token reviewer JWT mode for a gateway outside the cluster.")

	err = newClient().ValidateReachable(t.Context(), ReachabilityCheck{Target: (&scripted{answers: []any{errors.New("tunnel closed")}}).target()})
	wantError(t, err, 400, "BadRequest", "Failed to reach the Kubernetes API server at "+testHost+": tunnel closed")
}

func TestValidateReachable_ReviewAnsweredByThrowing(t *testing.T) {
	unauthorized := &RequestError{Status: 401, Body: []byte(`{"message":"Unauthorized"}`)}
	s := &scripted{answers: []any{respond(200, `{}`), unauthorized}}
	err := newClient().ValidateReachable(t.Context(), ReachabilityCheck{Target: s.target(), TokenReviewerJwt: "rvw-jwt"})
	wantError(t, err, 401, "KubernetesTokenReviewerUnauthorized", "Unauthorized")

	forbidden := &RequestError{Status: 403}
	s = &scripted{answers: []any{respond(200, `{}`), forbidden}}
	err = newClient().ValidateReachable(t.Context(), ReachabilityCheck{Target: s.target(), TokenReviewerJwt: "rvw-jwt"})
	wantError(t, err, 401, "KubernetesTokenReviewerForbidden", default403Message)
}

func reviewOf(t *testing.T, s *scripted, in TokenReview) (models.ReviewedServiceAccount, error) {
	t.Helper()
	in.Target, in.Login = s.target(), testLogin
	if in.Jwt == "" {
		in.Jwt = "sa-jwt"
	}
	return newClient().ReviewServiceAccountToken(t.Context(), in)
}

func TestReviewServiceAccountToken_ReturnsTheServiceAccount(t *testing.T) {
	s := &scripted{answers: []any{respond(201, `{"status":{"authenticated":true,"user":{"username":"system:serviceaccount:infisical:gateway"},"audiences":["infisical"]}}`)}}
	reviewed, err := reviewOf(t, s, TokenReview{TokenReviewerJwt: "rvw-jwt", AllowedAudience: "infisical"})
	if err != nil {
		t.Fatalf("ReviewServiceAccountToken: %v", err)
	}
	if reviewed.Namespace != "infisical" || reviewed.ServiceAccountName != "gateway" || len(reviewed.Audiences) != 1 {
		t.Fatalf("unexpected %+v", reviewed)
	}
	sent := s.calls[0]
	raw, _ := json.Marshal(sent.body)
	if sent.headers["Authorization"] != "Bearer rvw-jwt" ||
		string(raw) != `{"apiVersion":"authentication.k8s.io/v1","kind":"TokenReview","spec":{"audiences":["infisical"],"token":"sa-jwt"}}` {
		t.Fatalf("unexpected request %+v %s", sent.headers, raw)
	}
}

func TestReviewServiceAccountToken_Credential(t *testing.T) {
	ok := `{"status":{"authenticated":true,"user":{"username":"system:serviceaccount:ns:sa"}}}`
	s := &scripted{answers: []any{respond(201, ok)}}
	reviewed, err := reviewOf(t, s, TokenReview{})
	if err != nil || s.calls[0].headers["Authorization"] != "Bearer sa-jwt" {
		t.Fatalf("with no reviewer the incoming token reviews itself, got %v %+v", err, s.calls[0].headers)
	}
	if reviewed.Audiences == nil {
		t.Fatal("audiences should be empty, not nil")
	}

	s = &scripted{answers: []any{respond(201, ok)}}
	if _, err := reviewOf(t, s, TokenReview{TokenReviewerJwt: "rvw-jwt", IsGatewayReviewer: true}); err != nil {
		t.Fatalf("ReviewServiceAccountToken: %v", err)
	}
	if _, sent := s.calls[0].headers["Authorization"]; sent {
		t.Fatal("no credential is sent when the gateway reviews")
	}
}

func TestReviewServiceAccountToken_Refusals(t *testing.T) {
	cases := []struct {
		name    string
		answer  any
		reason  models.LoginFailureReason
		message string
	}{
		{"403 from the API server", &RequestError{Status: 403}, models.ReasonTokenReviewForbidden, default403Message},
		{"401 from the API server", &RequestError{Status: 401}, models.ReasonTokenReviewForbidden, default401Message},
		{"echoed tokens are redacted", &RequestError{Status: 400, Body: []byte(`{"message":"bad token sa-jwt sent by reviewer-jwt"}`)},
			models.ReasonTokenReviewRequestFailed, "bad token [REDACTED] sent by [REDACTED]"},
		{"the request cannot be made", errors.New("socket hang up"), models.ReasonTokenReviewRequestFailed,
			"Could not reach the Kubernetes API server at " + testHost + " to review the service account token."},
		{"a Status object", respond(200, `{"kind":"Status","status":"Failure","message":"tokenreviews is forbidden"}`),
			models.ReasonTokenReviewMalformedResponse, "The Kubernetes API server did not return a token review: tokenreviews is forbidden"},
		{"not an object", respond(200, `nope`), models.ReasonTokenReviewMalformedResponse,
			"The Kubernetes API server did not return a token review: the response did not contain a review result"},
		{"a review error", respond(201, `{"status":{"error":"token expired"}}`), models.ReasonTokenReviewError, "Kubernetes token review failed: token expired"},
		{"not authenticated", respond(201, `{"status":{"authenticated":false}}`), models.ReasonTokenNotAuthenticated,
			"Access denied: the Kubernetes service account token is not authenticated."},
		{"not a service account", respond(201, `{"status":{"authenticated":true,"user":{"username":"kubernetes-admin"}}}`), models.ReasonNotAServiceAccount,
			"Access denied: 'kubernetes-admin' is not a Kubernetes service account. The gateway must authenticate with a service account token."},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := reviewOf(t, &scripted{answers: []any{tc.answer}}, TokenReview{TokenReviewerJwt: "reviewer-jwt"})
			wantRefusal(t, err, tc.reason, tc.message)
		})
	}
}

func TestRedactCredentials(t *testing.T) {
	got := redactCredentials("token abc123 and eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.sig leaked", "abc123")
	if got != "token [REDACTED] and [REDACTED] leaked" {
		t.Fatalf("got %q", got)
	}
}

func TestDirectExecutor_SendsToTheHostWithTheGivenHeaders(t *testing.T) {
	c := newClient()
	c.hosts.lookup = func(context.Context, string) ([]net.IP, error) { return []net.IP{net.ParseIP("34.120.0.1")}, nil }
	var got *http.Request
	var sent string
	c.roundTrip = func(_ *http.Transport, req *http.Request) (*http.Response, error) {
		got = req
		raw, _ := io.ReadAll(req.Body)
		sent = string(raw)
		return &http.Response{StatusCode: 403, Status: "403 Forbidden", Body: io.NopCloser(strings.NewReader(`{"message":"no"}`))}, nil
	}
	target := c.DirectExecutor("k8s.example.com:6443", "", true)
	if target.Name != "k8s.example.com:6443" {
		t.Fatalf("target name %q", target.Name)
	}
	res, err := target.Executor(t.Context(), "post", tokenReviewPath, map[string]string{"a": "b"}, map[string]string{"Authorization": "Bearer x"})
	if err != nil {
		t.Fatalf("Executor: %v", err)
	}
	if res.Status != 403 || string(res.Body) != `{"message":"no"}` {
		t.Fatalf("any status is a response, got %+v", res)
	}
	if got.Method != http.MethodPost || got.URL.String() != "https://k8s.example.com:6443"+tokenReviewPath || got.Header.Get("Authorization") != "Bearer x" || sent != `{"a":"b"}` {
		t.Fatalf("unexpected request %s %s %v %q", got.Method, got.URL, got.Header, sent)
	}
}

func TestDirectExecutor_RefusesAHostThatResolvesPrivately(t *testing.T) {
	c := newClient()
	c.hosts.lookup = func(context.Context, string) ([]net.IP, error) { return []net.IP{net.ParseIP("127.0.0.1")}, nil }
	c.roundTrip = func(*http.Transport, *http.Request) (*http.Response, error) {
		t.Fatal("a private address must not be dialed")
		return nil, nil
	}
	if _, err := c.DirectExecutor(testHost, "", true).Executor(t.Context(), "get", "/version", nil, nil); err == nil {
		t.Fatal("want a refusal")
	}
}
