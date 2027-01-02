package webui

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/go-chi/chi/v5"
	"github.com/stretchr/testify/require"
)

const builtIndex = `<html><head><meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src 'self' https://api.example.com; img-src 'self' data:; frame-src https://a.example; font-src 'self'; media-src 'self';">` +
	`<script src="/runtime-ui-env.js"></script><script type="module" src="/assets/index-abc.js"></script><link rel="stylesheet" href="/assets/index-abc.css"></head><body></body></html>`

type fakeStorage struct {
	hostnames []string
	err       error
}

func (f *fakeStorage) AllowedStorageHostnames(context.Context) ([]string, error) {
	return f.hostnames, f.err
}

func testBuild() fstest.MapFS {
	return fstest.MapFS{
		"index.html":             {Data: []byte(builtIndex)},
		"assets/index-abc.js":    {Data: []byte("console.log(1)")},
		"locales/en/common.json": {Data: []byte(`{"a":"b"}`)},
		".gitkeep":               {Data: nil},
	}
}

func newServer(t *testing.T, opts *Options) http.Handler {
	t.Helper()
	if opts.Logger == nil {
		opts.Logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	if opts.Storage == nil {
		opts.Storage = &fakeStorage{}
	}
	opts.RequestID = func(context.Context) string { return "req-1" }
	mux := chi.NewRouter()
	mux.Get("/api/status", func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("ok")) })
	require.NoError(t, Mount(mux, opts))
	return mux
}

func do(h http.Handler, method, target string) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequestWithContext(context.Background(), method, target, http.NoBody))
	return rec
}

func TestPrepareIndex_NoCDNNotCloud(t *testing.T) {
	require.Equal(t, builtIndex, PrepareIndex(builtIndex, IndexOptions{}))
}

func TestPrepareIndex_CDNHost(t *testing.T) {
	out := PrepareIndex(builtIndex, IndexOptions{CDNHost: "https://cdn.example.com"})

	require.Contains(t, out, `src="https://cdn.example.com/assets/index-abc.js"`)
	require.Contains(t, out, `href="https://cdn.example.com/assets/index-abc.css"`)
	require.Contains(t, out, `src="/runtime-ui-env.js"`)
	for _, directive := range []string{"script-src", "style-src", "font-src", "connect-src", "media-src"} {
		require.Contains(t, out, directive+" 'self' https://cdn.example.com")
	}
	require.Contains(t, out, "default-src 'self';")
	require.Contains(t, out, "img-src 'self' data:;")
}

func TestPrepareIndex_Cloud(t *testing.T) {
	out := PrepareIndex(builtIndex, IndexOptions{IsCloud: true})

	require.Contains(t, out, "script-src 'self' 'wasm-unsafe-eval' https://www.googletagmanager.com")
	require.Contains(t, out, "https://js.usemessages.com;")
	require.Contains(t, out, "frame-src https://a.example https://www.googletagmanager.com https://bid.g.doubleclick.net https://td.doubleclick.net;")
	require.Contains(t, out, "connect-src 'self' https://api.example.com https://www.googletagmanager.com")
	require.Contains(t, out, "img-src 'self' data: https://www.googletagmanager.com")
	require.Contains(t, out, "style-src 'self' 'unsafe-inline';")
}

func TestWithAllowedStorageHostnames_ExtendsFirstConnectSrcOnly(t *testing.T) {
	page := "connect-src 'self'; img-src 'self'; connect-src 'none';"

	out := WithAllowedStorageHostnames(page, []string{"bucket.s3.amazonaws.com", "r2.example.com"})

	require.Equal(t, "connect-src 'self' https://bucket.s3.amazonaws.com https://r2.example.com; img-src 'self'; connect-src 'none';", out)
	require.Equal(t, page, WithAllowedStorageHostnames(page, nil))
}

func TestMount_RuntimeEnvScript(t *testing.T) {
	h := newServer(t, &Options{RuntimeEnv: RuntimeEnv{
		PosthogAPIKey: "phc_<key>", TelemetryCapturingEnabled: true,
	}})

	rec := do(h, http.MethodGet, "/runtime-ui-env.js")

	require.Equal(t, http.StatusOK, rec.Code)
	require.Equal(t, "application/javascript; charset=utf-8", rec.Header().Get("Content-Type"))
	body := rec.Body.String()
	require.True(t, strings.HasPrefix(body,
		`window.__INFISICAL_RUNTIME_ENV__ = Object.freeze({"POSTHOG_API_KEY":"phc_<key>","TELEMETRY_CAPTURING_ENABLED":true,"CDN_HOST":""});`+"\n        window.__toCdnUrl = function(filename) {"), body)
	require.True(t, strings.HasSuffix(body, "};"))
}

func TestMount_NotStandaloneServesNoUI(t *testing.T) {
	h := newServer(t, &Options{Build: testBuild()})

	require.Equal(t, http.StatusOK, do(h, http.MethodGet, "/runtime-ui-env.js").Code)
	require.Equal(t, http.StatusNotFound, do(h, http.MethodGet, "/login").Code)
	require.Equal(t, http.StatusNotFound, do(h, http.MethodGet, "/assets/index-abc.js").Code)
}

func TestMount_StandaloneWithoutBuildFails(t *testing.T) {
	mux := chi.NewRouter()

	err := Mount(mux, &Options{Standalone: true, Build: fstest.MapFS{".gitkeep": {}}, Storage: &fakeStorage{}})

	require.ErrorIs(t, err, ErrNoBuild)
	require.Equal(t, http.StatusNotFound, do(mux, http.MethodGet, "/login").Code)
}

func TestMount_EmbeddedPlaceholderHasNoBuild(t *testing.T) {
	if _, err := Build().Open("index.html"); err == nil {
		t.Skip("a frontend build is embedded")
	}
	err := Mount(chi.NewRouter(), &Options{Standalone: true, Build: Build(), Storage: &fakeStorage{}})
	require.ErrorIs(t, err, ErrNoBuild)
}

func TestMount_StaticFiles(t *testing.T) {
	h := newServer(t, &Options{Standalone: true, Build: testBuild()})

	asset := do(h, http.MethodGet, "/assets/index-abc.js")
	require.Equal(t, http.StatusOK, asset.Code)
	require.Equal(t, "console.log(1)", asset.Body.String())
	require.Equal(t, "public, max-age=2592000, immutable", asset.Header().Get("Cache-Control"))
	require.Contains(t, asset.Header().Get("Content-Type"), "javascript")
	require.NotEmpty(t, asset.Header().Get("ETag"))

	revalidate := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/assets/index-abc.js", http.NoBody)
	revalidate.Header.Set("If-None-Match", asset.Header().Get("ETag"))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, revalidate)
	require.Equal(t, http.StatusNotModified, rec.Code)

	head := do(h, http.MethodHead, "/assets/index-abc.js")
	require.Equal(t, http.StatusOK, head.Code)
	require.Empty(t, head.Body.String())

	locale := do(h, http.MethodGet, "/locales/en/common.json")
	require.Equal(t, http.StatusOK, locale.Code)
	require.Equal(t, "no-cache", locale.Header().Get("Cache-Control"))

	require.Equal(t, http.StatusOK, do(h, http.MethodGet, "/index.html").Code)
	for _, target := range []string{"/assets/index-abc.js", "/login", "/api/status"} {
		require.Equal(t, http.StatusNotFound, do(h, http.MethodPost, target).Code, target)
	}
}

func TestMount_SPAFallback(t *testing.T) {
	storage := &fakeStorage{hostnames: []string{"bucket.example.com"}}
	h := newServer(t, &Options{Standalone: true, Build: testBuild(), Storage: storage})

	for _, target := range []string{"/", "/login", "/organizations/abc/projects?tab=1", "/assets/missing.js", "/.gitkeep"} {
		rec := do(h, http.MethodGet, target)
		require.Equal(t, http.StatusOK, rec.Code, target)
		require.Equal(t, "text/html; charset=utf-8", rec.Header().Get("Content-Type"))
		require.Equal(t, "no-cache, no-store, must-revalidate", rec.Header().Get("Cache-Control"))
		require.Equal(t, "no-cache", rec.Header().Get("Pragma"))
		require.Equal(t, "0", rec.Header().Get("Expires"))
		require.Contains(t, rec.Body.String(), "connect-src 'self' https://api.example.com https://bucket.example.com;")
	}
}

func TestMount_SPAFallbackSurvivesSettingsFailure(t *testing.T) {
	h := newServer(t, &Options{Standalone: true, Build: testBuild(), Storage: &fakeStorage{err: errors.New("db down")}})

	rec := do(h, http.MethodGet, "/login")

	require.Equal(t, http.StatusOK, rec.Code)
	require.Equal(t, builtIndex, rec.Body.String())
}

func TestMount_UnknownAPIPathIsNotFound(t *testing.T) {
	h := newServer(t, &Options{Standalone: true, Build: testBuild()})

	rec := do(h, http.MethodGet, "/api/v1/nope?x=1")

	require.Equal(t, http.StatusNotFound, rec.Code)
	require.JSONEq(t, `{"reqId":"req-1","statusCode":404,"message":"Route GET:/api/v1/nope?x=1 not found","error":"Not Found","documentationUrl":"https://infisical.com/docs/api-reference"}`, rec.Body.String())
	require.Equal(t, "ok", do(h, http.MethodGet, "/api/status").Body.String())
}
