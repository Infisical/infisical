package middlewares

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/platform/httpx/reqctx"
)

type recordedRequests struct{ metrics []RequestMetric }

func (r *recordedRequests) RecordRequest(_ context.Context, metric *RequestMetric) {
	r.metrics = append(r.metrics, *metric)
}

func TestAPIMetrics_RecordsTheRouteTemplateStatusAndCaller(t *testing.T) {
	recorder := &recordedRequests{}
	mux := chi.NewRouter()
	mux.Use(APIMetrics(recorder, func(r *http.Request) bool { return strings.HasPrefix(r.URL.Path, "/assets/") }))
	mux.Get("/api/v1/projects/{projectId}", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusTeapot) })
	mux.Get("/api/v1/ok", func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("ok")) })
	mux.Get("/assets/*", func(http.ResponseWriter, *http.Request) {})

	serve := func(method, target string) {
		req := httptest.NewRequestWithContext(t.Context(), method, target, http.NoBody)
		req = req.WithContext(reqctx.WithClient(req.Context(), reqctx.Client{IP: "1.2.3.4", UserAgent: "cli"}))
		mux.ServeHTTP(httptest.NewRecorder(), req)
	}
	serve("GET", "/api/v1/projects/abc")
	serve("GET", "/api/v1/ok")
	serve("GET", "/assets/app.js")
	serve("GET", "/nope")

	require.Len(t, recorder.metrics, 3)
	first := recorder.metrics[0]
	require.Equal(t, "/api/v1/projects/{projectId}", first.Route)
	require.Equal(t, http.StatusTeapot, first.Status)
	require.Equal(t, "GET", first.CoreMethod)
	require.Equal(t, "1.2.3.4", first.IP)
	require.Equal(t, "cli", first.UserAgent)
	require.Equal(t, http.StatusOK, recorder.metrics[1].Status)
	require.Equal(t, http.StatusNotFound, recorder.metrics[2].Status)
	require.Empty(t, recorder.metrics[2].Route)
}

func TestNormalizeMethod(t *testing.T) {
	require.Equal(t, "GET", NormalizeMethod(""))
	require.Equal(t, "PATCH", NormalizeMethod("patch"))
	require.Equal(t, "QUERY", NormalizeMethod("QUERY"))
	require.Equal(t, "_OTHER", NormalizeMethod("PROPFIND"))
}
