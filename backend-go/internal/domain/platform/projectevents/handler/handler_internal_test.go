package handler

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/projectevents/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

var testActorID = uuid.MustParse("6f1c1d5e-3a57-4c0e-9d0b-0d9f5d3b8a11")

type fakeStream struct {
	chunks chan string
	mu     sync.Mutex
	closed int
	done   chan struct{}
}

func newFakeStream() *fakeStream {
	return &fakeStream{chunks: make(chan string, 8), done: make(chan struct{})}
}

func (s *fakeStream) Chunks() <-chan string { return s.chunks }

func (s *fakeStream) Close() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.closed++
	if s.closed == 1 {
		close(s.done)
	}
}

func (s *fakeStream) waitClosed(t *testing.T) {
	t.Helper()
	select {
	case <-s.done:
	case <-time.After(2 * time.Second):
		t.Fatal("stream was not closed")
	}
}

type fakeSubscriber struct {
	stream *fakeStream
	err    error

	calls     int
	actor     *auth.Identity
	projectID string
	register  []models.Registration
}

func (f *fakeSubscriber) Subscribe(_ context.Context, actor *auth.Identity, projectID string, register []models.Registration) (Stream, error) {
	f.calls++
	f.actor, f.projectID, f.register = actor, projectID, register
	if f.err != nil {
		return nil, f.err
	}
	return f.stream, nil
}

func newServer(t *testing.T, sub *fakeSubscriber, timeout time.Duration) *httptest.Server {
	t.Helper()
	ew := httpx.NewErrorWriter(slog.New(slog.NewTextHandler(io.Discard, nil)))
	mux := chi.NewRouter()
	r := route.NewRouter(mux, &route.Hooks{
		WriteError: ew.Write,
		Auth: func(route.AuthSpec) func(http.Handler) http.Handler {
			return func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
					if req.Header.Get("Authorization") == "" {
						ew.Write(w, req, errutil.Unauthorized("Token missing"))
						return
					}
					next.ServeHTTP(w, req.WithContext(auth.WithIdentity(req.Context(), &auth.Identity{ActorID: testActorID})))
				})
			}
		},
	}, route.NewSpec())
	h := New(sub)
	h.timeout = timeout
	r.Route("/api/v1/events", h.Register)
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv
}

func post(t *testing.T, ctx context.Context, srv *httptest.Server, body string, authed bool) *http.Response {
	t.Helper()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, srv.URL+"/api/v1/events/subscribe/project-events", strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	if authed {
		req.Header.Set("Authorization", "Bearer t")
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = res.Body.Close() })
	return res
}

const validBody = `{"projectId":" p1 ","register":[{"event":"secret:create"},{"event":"secret:update","conditions":{"environmentSlug":"dev"}},{"event":"secret:delete","conditions":{"secretPath":"/app/**"}}]}`

func TestSubscribe_StreamsFramesWithSSEHeaders(t *testing.T) {
	sub := &fakeSubscriber{stream: newFakeStream()}
	srv := newServer(t, sub, time.Hour)

	res := post(t, context.Background(), srv, validBody, true) //nolint:bodyclose // post closes the body in t.Cleanup

	if res.StatusCode != http.StatusOK {
		t.Fatalf("status = %d", res.StatusCode)
	}
	for name, want := range map[string]string{
		"Cache-Control":     "no-cache",
		"Content-Type":      "text/event-stream",
		"X-Accel-Buffering": "no",
	} {
		if got := res.Header.Get(name); got != want {
			t.Errorf("%s = %q, want %q", name, got, want)
		}
	}

	sub.stream.chunks <- "event: ping\n\n"
	sub.stream.chunks <- "event: secret:create\ndata: {\"a\":1}\n\n"
	reader := bufio.NewReader(res.Body)
	got := ""
	for range 5 {
		line, err := reader.ReadString('\n')
		if err != nil {
			t.Fatalf("read: %v", err)
		}
		got += line
	}
	if want := "event: ping\n\nevent: secret:create\ndata: {\"a\":1}\n\n"; got != want {
		t.Fatalf("stream = %q, want %q", got, want)
	}

	if sub.projectID != "p1" || sub.actor == nil || sub.actor.ActorID != testActorID {
		t.Fatalf("subscribe called with project %q actor %+v", sub.projectID, sub.actor)
	}
	if len(sub.register) != 3 {
		t.Fatalf("register = %+v", sub.register)
	}
	if r := sub.register[0]; r != (models.Registration{Event: models.SecretCreate}) {
		t.Errorf("register[0] = %+v", r)
	}
	if r := sub.register[1]; r != (models.Registration{Event: r.Event, SecretPath: "/", EnvironmentSlug: "dev"}) {
		t.Errorf("register[1] = %+v", r)
	}
	if r := sub.register[2]; r != (models.Registration{Event: r.Event, SecretPath: "/app/**"}) {
		t.Errorf("register[2] = %+v", r)
	}
}

func TestSubscribe_ClientDisconnectClosesStream(t *testing.T) {
	sub := &fakeSubscriber{stream: newFakeStream()}
	srv := newServer(t, sub, time.Hour)
	ctx, cancel := context.WithCancel(context.Background())

	res := post(t, ctx, srv, validBody, true) //nolint:bodyclose // post closes the body in t.Cleanup
	if res.StatusCode != http.StatusOK {
		t.Fatalf("status = %d", res.StatusCode)
	}
	cancel()

	sub.stream.waitClosed(t)
}

func TestSubscribe_ServerSideEndClosesResponse(t *testing.T) {
	sub := &fakeSubscriber{stream: newFakeStream()}
	srv := newServer(t, sub, time.Hour)

	res := post(t, context.Background(), srv, validBody, true) //nolint:bodyclose // post closes the body in t.Cleanup
	sub.stream.chunks <- "event: error\n\n"
	close(sub.stream.chunks)

	body, err := io.ReadAll(res.Body)
	if err != nil || string(body) != "event: error\n\n" {
		t.Fatalf("body = %q, err = %v", body, err)
	}
	sub.stream.waitClosed(t)
}

func TestSubscribe_ConnectionTimeoutEndsStream(t *testing.T) {
	sub := &fakeSubscriber{stream: newFakeStream()}
	srv := newServer(t, sub, 50*time.Millisecond)

	res := post(t, context.Background(), srv, validBody, true) //nolint:bodyclose // post closes the body in t.Cleanup

	if _, err := io.ReadAll(res.Body); err != nil {
		t.Fatalf("read: %v", err)
	}
	sub.stream.waitClosed(t)
}

func TestSubscribe_RejectionFromSubscriberIsReturnedAsJSON(t *testing.T) {
	sub := &fakeSubscriber{err: errutil.RateLimit("You have reached your maximum concurrent event subscriptions for this project.")}
	srv := newServer(t, sub, time.Hour)

	res := post(t, context.Background(), srv, validBody, true) //nolint:bodyclose // post closes the body in t.Cleanup

	if res.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("status = %d", res.StatusCode)
	}
	var body struct {
		Error   string `json:"error"`
		Message string `json:"message"`
	}
	if err := json.NewDecoder(res.Body).Decode(&body); err != nil {
		t.Fatal(err)
	}
	if body.Error != "RateLimitExceeded" || !strings.HasPrefix(body.Message, "You have reached") {
		t.Fatalf("body = %+v", body)
	}
	if got := res.Header.Get("Content-Type"); strings.HasPrefix(got, "text/event-stream") {
		t.Fatalf("rejection sent with SSE content type")
	}
}

func TestSubscribe_InvalidRequestsNeverReachSubscriber(t *testing.T) {
	tooMany := `{"projectId":"p1","register":[` + strings.Repeat(`{"event":"secret:create"},`, 10) + `{"event":"secret:create"}]}`
	cases := []struct {
		name   string
		body   string
		authed bool
		status int
	}{
		{"unauthenticated", validBody, false, http.StatusUnauthorized},
		{"missing projectId", `{"register":[{"event":"secret:create"}]}`, true, http.StatusUnprocessableEntity},
		{"missing register", `{"projectId":"p1"}`, true, http.StatusUnprocessableEntity},
		{"empty register", `{"projectId":"p1","register":[]}`, true, http.StatusUnprocessableEntity},
		{"more than ten registrations", tooMany, true, http.StatusUnprocessableEntity},
		{"unknown event", `{"projectId":"p1","register":[{"event":"secret:read"}]}`, true, http.StatusUnprocessableEntity},
		{"missing event", `{"projectId":"p1","register":[{}]}`, true, http.StatusUnprocessableEntity},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			sub := &fakeSubscriber{stream: newFakeStream()}
			srv := newServer(t, sub, time.Hour)

			res := post(t, context.Background(), srv, tc.body, tc.authed) //nolint:bodyclose // post closes the body in t.Cleanup

			if res.StatusCode != tc.status {
				t.Fatalf("status = %d, want %d", res.StatusCode, tc.status)
			}
			if sub.calls != 0 {
				t.Fatalf("subscriber was called %d times", sub.calls)
			}
		})
	}
}

func TestSubscribe_TenRegistrationsAccepted(t *testing.T) {
	sub := &fakeSubscriber{stream: newFakeStream()}
	close(sub.stream.chunks)
	srv := newServer(t, sub, time.Hour)
	body := `{"projectId":"p1","register":[` + strings.Repeat(`{"event":"secret:import-mutation"},`, 9) + `{"event":"secret:create"}]}`

	res := post(t, context.Background(), srv, body, true) //nolint:bodyclose // post closes the body in t.Cleanup

	if res.StatusCode != http.StatusOK || len(sub.register) != 10 {
		t.Fatalf("status = %d, registrations = %d", res.StatusCode, len(sub.register))
	}
}
