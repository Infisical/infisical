package swaggerui

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
)

func get(t *testing.T, handler http.Handler, path string) *httptest.ResponseRecorder {
	t.Helper()
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequestWithContext(t.Context(), http.MethodGet, path, http.NoBody))
	return rec
}

func TestMount_ServesIndexAssetsAndInitializer(t *testing.T) {
	mux := chi.NewRouter()
	if err := Mount(mux, "/api/docs"); err != nil {
		t.Fatal(err)
	}

	index := get(t, mux, "/api/docs")
	if index.Code != http.StatusOK || index.Header().Get("Content-Type") != "text/html; charset=utf-8" {
		t.Fatalf("index: %d %q", index.Code, index.Header().Get("Content-Type"))
	}
	for _, asset := range []string{"swagger-ui.css", "index.css", "swagger-ui-bundle.js", "swagger-ui-standalone-preset.js", "favicon-32x32.png", "oauth2-redirect.html"} {
		if asset != "oauth2-redirect.html" && !strings.Contains(index.Body.String(), "/api/docs/static/"+asset) {
			t.Errorf("index does not link %s", asset)
		}
		if rec := get(t, mux, "/api/docs/static/"+asset); rec.Code != http.StatusOK || rec.Body.Len() == 0 {
			t.Errorf("%s: status %d, %d bytes", asset, rec.Code, rec.Body.Len())
		}
	}

	initializer := get(t, mux, "/api/docs/static/swagger-initializer.js")
	if initializer.Code != http.StatusOK || initializer.Header().Get("Content-Type") != "application/javascript; charset=utf-8" {
		t.Fatalf("initializer: %d %q", initializer.Code, initializer.Header().Get("Content-Type"))
	}
	if !strings.Contains(initializer.Body.String(), "url: resolveUrl('./json')") {
		t.Error("initializer does not point the UI at ./json")
	}
}

func TestMount_RedirectsStaticIndexAndRejectsUnknownAssets(t *testing.T) {
	mux := chi.NewRouter()
	if err := Mount(mux, "/api/docs"); err != nil {
		t.Fatal(err)
	}
	redirect := get(t, mux, "/api/docs/static/index.html")
	if redirect.Code != http.StatusFound || redirect.Header().Get("Location") != "/api/docs/" {
		t.Errorf("static index: %d %q", redirect.Code, redirect.Header().Get("Location"))
	}
	for _, path := range []string{"/api/docs/static/missing.js", "/api/docs/static/", "/api/docs/static/../swaggerui.go"} {
		if rec := get(t, mux, path); rec.Code != http.StatusNotFound {
			t.Errorf("%s: status %d, want 404", path, rec.Code)
		}
	}
}
