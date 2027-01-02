package clients

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"testing"

	"github.com/infisical/api/internal/domain/platform/identityauth/service"
	k8s "github.com/infisical/api/internal/domain/platform/resourceauth/clients/kubernetes"
	"github.com/infisical/api/internal/platform/errutil"
)

// kubernetesCall is one request a fake target received.
type kubernetesCall struct {
	method, path string
	body         any
	headers      map[string]string
}

// fakeKubernetesTarget answers every request with res or err and records it.
func fakeKubernetesTarget(res *k8s.Response, err error) (k8s.Target, *[]kubernetesCall) {
	calls := &[]kubernetesCall{}
	return k8s.Target{Name: "k8s.example.com", Executor: func(_ context.Context, method, path string, body any, headers map[string]string) (*k8s.Response, error) {
		*calls = append(*calls, kubernetesCall{method, path, body, headers})
		return res, err
	}}, calls
}

func testKubernetesAPI() *KubernetesAPI {
	return &KubernetesAPI{Logger: slog.New(slog.NewTextHandler(io.Discard, nil))}
}

func assertNamedError(t *testing.T, err error, status int, name, message string) {
	t.Helper()
	var e *errutil.Error
	if !errors.As(err, &e) || e.Status != status || e.Name != name || e.Message != message {
		t.Fatalf("error = %#v, want %d %s %q", err, status, name, message)
	}
}

func TestKubernetesReview(t *testing.T) {
	const reviewerJWT = "eyJhbGciOiJSUzI1NiJ9.reviewer.sig"
	request := func(target k8s.Target) *service.KubernetesReviewRequest {
		return &service.KubernetesReviewRequest{IdentityID: "id", Target: target, ReviewerJWT: reviewerJWT, ServiceAccountJWT: "sa-jwt", AllowedAudience: "infisical"}
	}

	t.Run("sends a TokenReview as the reviewer and reads the answer", func(t *testing.T) {
		target, calls := fakeKubernetesTarget(&k8s.Response{Status: 201, Body: []byte(
			`{"status":{"authenticated":true,"user":{"username":"system:serviceaccount:default:app"},"audiences":["infisical"]}}`)}, nil)
		got, err := testKubernetesAPI().Review(t.Context(), request(target))
		if err != nil {
			t.Fatalf("Review: %v", err)
		}
		if !got.HasStatus || !got.Authenticated || got.Error != nil || got.Username != "system:serviceaccount:default:app" || got.Audiences[0] != "infisical" {
			t.Fatalf("review = %+v", got)
		}
		call := (*calls)[0]
		sent, _ := json.Marshal(call.body)
		if call.path != "/apis/authentication.k8s.io/v1/tokenreviews" || call.headers["Authorization"] != "Bearer "+reviewerJWT ||
			string(sent) != `{"apiVersion":"authentication.k8s.io/v1","kind":"TokenReview","spec":{"audiences":["infisical"],"token":"sa-jwt"}}` {
			t.Fatalf("call = %+v body %s", call, sent)
		}
	})

	t.Run("asks a gateway to review with its own service account", func(t *testing.T) {
		target, calls := fakeKubernetesTarget(&k8s.Response{Status: 200, Body: []byte(`{"status":{"error":"token expired"}}`)}, nil)
		in := request(target)
		in.ReviewerJWT, in.UseGatewayServiceAccount = "", true
		got, err := testKubernetesAPI().Review(t.Context(), in)
		if err != nil || got.Error == nil || *got.Error != "token expired" {
			t.Fatalf("Review = %+v, %v", got, err)
		}
		headers := (*calls)[0].headers
		if _, sent := headers["Authorization"]; sent || headers["x-infisical-action"] != "use-k8s-sa" {
			t.Fatalf("headers = %v", headers)
		}
	})

	t.Run("an answer without a status, and no answer", func(t *testing.T) {
		target, _ := fakeKubernetesTarget(&k8s.Response{Status: 200, Body: []byte(`{}`)}, nil)
		got, err := testKubernetesAPI().Review(t.Context(), request(target))
		if err != nil || got == nil || got.HasStatus {
			t.Fatalf("Review = %+v, %v", got, err)
		}
		target, _ = fakeKubernetesTarget(&k8s.Response{Status: 200}, nil)
		got, err = testKubernetesAPI().Review(t.Context(), request(target))
		if err != nil || got != nil {
			t.Fatalf("Review = %+v, %v", got, err)
		}
	})

	t.Run("a refused reviewer refuses the login", func(t *testing.T) {
		target, _ := fakeKubernetesTarget(&k8s.Response{Status: 401, Body: []byte(`{"kind":"Status"}`)}, nil)
		_, err := testKubernetesAPI().Review(t.Context(), request(target))
		assertNamedError(t, err, http.StatusUnauthorized, "KubernetesTokenReviewerUnauthorized", reviewerUnauthorizedMessage)

		target, _ = fakeKubernetesTarget(&k8s.Response{Status: 403}, nil)
		_, err = testKubernetesAPI().Review(t.Context(), request(target))
		assertNamedError(t, err, http.StatusUnauthorized, "KubernetesTokenReviewerForbidden", reviewerForbiddenMessage)
	})

	t.Run("a failure status carries the server's message without credentials", func(t *testing.T) {
		target, _ := fakeKubernetesTarget(&k8s.Response{Status: 500, Body: []byte(`{"message":"bad token ` + reviewerJWT + `"}`)}, nil)
		_, err := testKubernetesAPI().Review(t.Context(), request(target))
		var e *errutil.Error
		if !errors.As(err, &e) || e.Status != http.StatusBadRequest || e.Name != "KubernetesTokenReviewRequestError" ||
			strings.Contains(e.Message, "reviewer") || !strings.HasPrefix(e.Message, "bad token ") {
			t.Fatalf("error = %#v", err)
		}
	})

	t.Run("transport failures name the hop and the host", func(t *testing.T) {
		target, _ := fakeKubernetesTarget(nil, &k8s.RequestError{Failure: k8s.FailureConnectionRefused, Err: errors.New("refused")})
		_, err := testKubernetesAPI().Review(t.Context(), request(target))
		assertNamedError(t, err, http.StatusBadRequest, "KubernetesConnectionRefused",
			"Failed to connect to Kubernetes API server at k8s.example.com: Connection refused. Verify the host URL and ensure the kubernetes api server is accessible.")

		target, _ = fakeKubernetesTarget(nil, &k8s.RequestError{Failure: k8s.FailureBlocked, Err: errors.New("blocked")})
		_, err = testKubernetesAPI().Review(t.Context(), request(target))
		assertError(t, err, http.StatusBadRequest, "Local IPs not allowed as URL")
	})

	t.Run("a gateway's own refusal passes through", func(t *testing.T) {
		target, _ := fakeKubernetesTarget(nil, errutil.BadRequest("No healthy gateways available in the pool"))
		_, err := testKubernetesAPI().Review(t.Context(), request(target))
		assertError(t, err, http.StatusBadRequest, "No healthy gateways available in the pool")
	})
}

func assertError(t *testing.T, err error, status int, message string) {
	t.Helper()
	var e *errutil.Error
	if !errors.As(err, &e) || e.Status != status || e.Message != message {
		t.Fatalf("error = %#v, want %d %q", err, status, message)
	}
}

func TestKubernetesProbes(t *testing.T) {
	t.Run("connectivity accepts any answer below 500", func(t *testing.T) {
		target, calls := fakeKubernetesTarget(&k8s.Response{Status: 401}, nil)
		if err := testKubernetesAPI().ValidateHostConnectivity(t.Context(), target, false); err != nil {
			t.Fatalf("ValidateHostConnectivity: %v", err)
		}
		if (*calls)[0].path != "/version" {
			t.Fatalf("call = %+v", (*calls)[0])
		}
		target, _ = fakeKubernetesTarget(&k8s.Response{Status: 503}, nil)
		assertNamedError(t, testKubernetesAPI().ValidateHostConnectivity(t.Context(), target, true), http.StatusBadRequest,
			"GatewayConnectionError", "Kubernetes API returned server error: 503 - Service Unavailable")
	})

	t.Run("an unreachable host is described", func(t *testing.T) {
		target, _ := fakeKubernetesTarget(nil, &k8s.RequestError{Failure: k8s.FailureTimeout, Err: errors.New("timeout")})
		assertNamedError(t, testKubernetesAPI().ValidateHostConnectivity(t.Context(), target, false), http.StatusBadRequest,
			"KubernetesHostConnectionTimeout", "Connection to Kubernetes host at k8s.example.com timed out. Verify network connectivity and firewall rules.")
	})

	reviewer := []struct {
		name        string
		res         k8s.Response
		jwt         string
		viaGateway  bool
		errorName   string
		wantMessage string
	}{
		{name: "a reviewer that may review", res: k8s.Response{Status: 201}, jwt: "jwt"},
		{name: "an expired reviewer", res: k8s.Response{Status: 401}, jwt: "jwt", errorName: "TokenReviewerPermissionError",
			wantMessage: "The token reviewer JWT is invalid or expired. Please provide a valid service account token with TokenReview permissions."},
		{name: "a gateway whose service account is refused", res: k8s.Response{Status: 401}, viaGateway: true, errorName: "GatewayTokenReviewPermissionError",
			wantMessage: "Gateway service account is not authorized. Verify the gateway is deployed correctly and has a valid service account."},
		{name: "a reviewer without the role", res: k8s.Response{Status: 403, Body: []byte(`{"message":"tokenreviews is forbidden"}`)}, jwt: "jwt", errorName: "TokenReviewerPermissionError",
			wantMessage: "tokenreviews is forbidden. Ensure the service account has the 'system:auth-delegator' ClusterRole binding."},
		{name: "a gateway without the role", res: k8s.Response{Status: 403}, viaGateway: true, errorName: "GatewayTokenReviewPermissionError",
			wantMessage: "Gateway service account does not have permission to perform TokenReviews.. Ensure the service account has the 'system:auth-delegator' ClusterRole binding."},
		{name: "another answer", res: k8s.Response{Status: 404}, jwt: "jwt", errorName: "TokenReviewerPermissionError",
			wantMessage: "Unexpected response from Kubernetes API: 404 - Not Found"},
	}
	for _, tc := range reviewer {
		t.Run(tc.name, func(t *testing.T) {
			target, calls := fakeKubernetesTarget(&tc.res, nil)
			err := testKubernetesAPI().ValidateTokenReviewerPermissions(t.Context(), target, tc.jwt, tc.viaGateway)
			if tc.wantMessage == "" {
				if err != nil {
					t.Fatalf("ValidateTokenReviewerPermissions: %v", err)
				}
			} else {
				assertNamedError(t, err, http.StatusBadRequest, tc.errorName, tc.wantMessage)
			}
			_, sentAuth := (*calls)[0].headers["Authorization"]
			if sentAuth != (tc.jwt != "") {
				t.Fatalf("headers = %v", (*calls)[0].headers)
			}
		})
	}
}
