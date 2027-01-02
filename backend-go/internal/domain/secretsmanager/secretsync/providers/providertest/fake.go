// Package providertest fakes destination APIs for secret sync provider tests.
package providertest

import (
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync"
	"testing"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/provider"
)

// Call is one request the fake received. URL keeps the host the provider addressed.
type Call struct {
	Method string
	URL    string
	Header http.Header
	Body   map[string]any
	Raw    string
}

// Reply is what a handler answers; Status 0 means 200.
type Reply struct {
	Status int
	Header http.Header
	Body   any
}

// API is a fake destination API. Every request any host receives through Deps().HTTPClient is
// recorded and answered by Handle.
type API struct {
	mu     sync.Mutex
	calls  []Call
	Handle func(c Call) Reply
	srv    *httptest.Server
}

func New(t *testing.T, handle func(c Call) Reply) *API {
	t.Helper()
	a := &API{Handle: handle}
	a.srv = httptest.NewServer(http.HandlerFunc(a.serve))
	t.Cleanup(a.srv.Close)
	return a
}

func (a *API) serve(w http.ResponseWriter, r *http.Request) {
	raw, _ := io.ReadAll(r.Body)
	c := Call{Method: r.Method, URL: r.Header.Get("X-Original-Url"), Header: r.Header, Raw: string(raw)}
	r.Header.Del("X-Original-Url")
	_ = json.Unmarshal(raw, &c.Body)
	a.mu.Lock()
	a.calls = append(a.calls, c)
	a.mu.Unlock()
	reply := Reply{}
	if a.Handle != nil {
		reply = a.Handle(c)
	}
	for k, v := range reply.Header {
		w.Header()[k] = v
	}
	status := reply.Status
	if status == 0 {
		status = http.StatusOK
	}
	if reply.Body != nil {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(reply.Body)
		return
	}
	w.WriteHeader(status)
}

// Calls returns the recorded requests, optionally only those with the given method.
func (a *API) Calls(method string) []Call {
	a.mu.Lock()
	defer a.mu.Unlock()
	var out []Call
	for _, c := range a.calls {
		if method == "" || c.Method == method {
			out = append(out, c)
		}
	}
	return out
}

// URLs returns the URLs of the recorded requests with the given method.
func (a *API) URLs(method string) []string {
	var out []string
	for _, c := range a.Calls(method) {
		out = append(out, c.URL)
	}
	return out
}

type redirect struct{ target *url.URL }

func (r redirect) RoundTrip(req *http.Request) (*http.Response, error) {
	out := req.Clone(req.Context())
	out.Header.Set("X-Original-Url", req.URL.String())
	out.URL.Scheme = r.target.Scheme
	out.URL.Host = r.target.Host
	out.Host = r.target.Host
	return http.DefaultTransport.RoundTrip(out)
}

// Deps returns provider deps whose HTTP client sends every request to the fake.
func (a *API) Deps() *provider.Deps {
	target, _ := url.Parse(a.srv.URL)
	return &provider.Deps{
		HTTPClient: &http.Client{Transport: redirect{target: target}},
		Logger:     slog.New(slog.NewTextHandler(io.Discard, nil)),
	}
}
