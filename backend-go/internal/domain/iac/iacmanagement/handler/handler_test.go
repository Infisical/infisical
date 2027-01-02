package handler

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/infisical/api/internal/domain/iac/iacmanagement/service"
	iactest "github.com/infisical/api/internal/domain/iac/iacmanagement/testing"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const webhookSecret = "webhook-secret"

// webhookApps knows the webhook secret and no installation, so a signed delivery starts nothing.
type webhookApps struct{}

func (webhookApps) Client(context.Context, string) (service.RepositoryClient, string, error) {
	return nil, "", nil
}

func (webhookApps) InstallationID(context.Context, string, bool) (string, error) { return "", nil }

func (webhookApps) WebhookSecret(context.Context) (string, error) { return webhookSecret, nil }

type fixture struct {
	handler *Handler
	router  http.Handler
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	fake := iactest.NewFake()
	logger := slog.New(slog.DiscardHandler)
	svc := service.New(t.Context(), logger, &service.Deps{
		Stores: fake.Stores(), Tx: pgtx.NewInMemoryRunner(fake.Stores(), fake.Snapshot), GitHub: webhookApps{},
	})
	h := New(svc, nil, httpx.NewErrorWriter(logger).Write)
	mux := chi.NewRouter()
	writeError := httpx.NewErrorWriter(logger).Write
	refuseAll := func(route.AuthSpec) func(http.Handler) http.Handler {
		return func(http.Handler) http.Handler {
			return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
				writeError(w, req, errutil.Unauthorized("Token missing"))
			})
		}
	}
	r := route.NewRouter(mux, &route.Hooks{Auth: refuseAll, WriteError: writeError}, nil)
	r.Route("/api/v1/iac/executor", h.RegisterExecutor)
	r.Route("/api/v1/iac/webhooks", h.RegisterWebhooks)
	return &fixture{handler: h, router: mux}
}

func (f *fixture) do(t *testing.T, req *http.Request) *httptest.ResponseRecorder {
	t.Helper()
	res := httptest.NewRecorder()
	f.router.ServeHTTP(res, req)
	return res
}

func sign(body string) string {
	mac := hmac.New(sha256.New, []byte(webhookSecret))
	mac.Write([]byte(body))
	return "sha256=" + hex.EncodeToString(mac.Sum(nil))
}

func webhook(t *testing.T, event, signature, body string) *http.Request {
	req := httptest.NewRequestWithContext(t.Context(), http.MethodPost, "/api/v1/iac/webhooks/github", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-GitHub-Event", event)
	req.Header.Set("X-Hub-Signature-256", signature)
	return req
}

func assertResponse(t *testing.T, res *httptest.ResponseRecorder, status int, contains string) {
	t.Helper()
	if res.Code != status || !strings.Contains(res.Body.String(), contains) {
		t.Fatalf("got %d %s, want %d containing %q", res.Code, res.Body.String(), status, contains)
	}
}

const pushBody = `{"ref":"refs/heads/main","after":"0123456789abcdef0123456789abcdef01234567","deleted":false,` +
	`"installation":{"id":42},"repository":{"full_name":"acme/infra"},"head_commit":{"message":"m"},"commits":[]}`

func TestWebhookRefusesMalformedSignatureBeforeReadingTheBody(t *testing.T) {
	f := newFixture(t)
	assertResponse(t, f.do(t, webhook(t, "push", "sha256=ABC", pushBody)), 401, `"message":"Invalid webhook signature"`)
}

func TestWebhookIgnoresEventsThatStartNoRuns(t *testing.T) {
	f := newFixture(t)
	assertResponse(t, f.do(t, webhook(t, "ping", sign("x"), "{}")), 200, `{"runIds":[]}`)
}

func TestWebhookRefusesWrongSignature(t *testing.T) {
	f := newFixture(t)
	assertResponse(t, f.do(t, webhook(t, "push", sign("other"), pushBody)), 401, `"message":"Invalid webhook signature"`)
}

func TestWebhookSignedPushForUnknownRepositoryStartsNothing(t *testing.T) {
	f := newFixture(t)
	assertResponse(t, f.do(t, webhook(t, "push", sign(pushBody), pushBody)), 200, `{"runIds":[]}`)
}

func TestWebhookRequiresContentLength(t *testing.T) {
	f := newFixture(t)
	req := webhook(t, "push", sign(pushBody), pushBody)
	req.ContentLength = -1
	assertResponse(t, f.do(t, req), 411, "A webhook delivery must declare its Content-Length")
}

func TestWebhookRefusesBodyOverTheLimit(t *testing.T) {
	f := newFixture(t)
	req := webhook(t, "push", sign(pushBody), pushBody)
	req.ContentLength = webhookBodyLimit + 1
	assertResponse(t, f.do(t, req), 413, "")
}

func TestWebhookRefusesWhenTooManyBodiesAreInFlight(t *testing.T) {
	f := newFixture(t)
	if !f.handler.webhookBodies.reserve(webhookBodiesInFlightLimit) {
		t.Fatal("could not fill the in-flight budget")
	}
	res := f.do(t, webhook(t, "push", sign(pushBody), pushBody))
	assertResponse(t, res, 503, "Too many webhook deliveries are arriving at once. Redeliver this one from the GitHub App.")
	if res.Header().Get("Retry-After") != "10" {
		t.Fatalf("Retry-After = %q", res.Header().Get("Retry-After"))
	}
	f.handler.webhookBodies.release(webhookBodiesInFlightLimit)
	assertResponse(t, f.do(t, webhook(t, "push", sign(pushBody), pushBody)), 200, `{"runIds":[]}`)
}

func TestExecutorRefusesMissingAndUnknownJobToken(t *testing.T) {
	f := newFixture(t)
	req := httptest.NewRequestWithContext(t.Context(), http.MethodPost, "/api/v1/iac/executor/job/heartbeat", nil)
	assertResponse(t, f.do(t, req), 401, `"message":"Missing job token"`)

	req = httptest.NewRequestWithContext(t.Context(), http.MethodPost, "/api/v1/iac/executor/job/logs", strings.NewReader("line"))
	req.Header.Set(jobTokenHeader, "not-a-token")
	req.Header.Set("Content-Type", "application/octet-stream")
	assertResponse(t, f.do(t, req), 401, `"message":"Invalid job token"`)
}

func TestExecutorValidatesResultBody(t *testing.T) {
	f := newFixture(t)
	req := httptest.NewRequestWithContext(t.Context(), http.MethodPost, "/api/v1/iac/executor/job/result", strings.NewReader(`{"exitCode":256}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set(jobTokenHeader, "not-a-token")
	assertResponse(t, f.do(t, req), 422, `"path":["exitCode"]`)
}

func TestDecodeBase64LikeNode(t *testing.T) {
	for text, want := range map[string]string{"aGk=": "hi", "aGk": "hi", "aGkh": "hi!", "": ""} {
		if got := string(decodeBase64(text)); got != want {
			t.Fatalf("decodeBase64(%q) = %q, want %q", text, got, want)
		}
	}
}
