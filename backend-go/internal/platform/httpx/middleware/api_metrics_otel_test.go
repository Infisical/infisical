package middlewares

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/go-chi/chi/v5"
	"go.opentelemetry.io/otel/metric/noop"

	"github.com/infisical/api/internal/platform/httpx/reqctx"
)

func TestFastifyRoute_RendersChiParamsAsColonParams(t *testing.T) {
	cases := map[string]string{
		"/api/v1/projects/{projectId}/tags/{tagId}": "/api/v1/projects/:projectId/tags/:tagId",
		"/api/v1/files/{id:[0-9]+}":                 "/api/v1/files/:id",
		"/api/status":                               "/api/status",
		"":                                          "",
	}
	for pattern, want := range cases {
		if got := FastifyRoute(pattern); got != want {
			t.Errorf("FastifyRoute(%q) = %q, want %q", pattern, got, want)
		}
	}
}

type captureRecorder struct{ metrics []RequestMetric }

func (c *captureRecorder) RecordRequest(_ context.Context, m *RequestMetric) {
	c.metrics = append(c.metrics, *m)
}

func TestAPIMetrics_CarriesLabelsRecordedByInnerHandlers(t *testing.T) {
	recorder := &captureRecorder{}
	router := chi.NewRouter()
	router.Use(APIMetrics(recorder, nil))
	router.Get("/projects/{projectId}", func(w http.ResponseWriter, r *http.Request) {
		reqctx.RecordOrg(r.Context(), "org-1", "Acme")
		reqctx.RecordUser(r.Context(), "user-1", "a@example.com")
		reqctx.RecordProject(r.Context(), "p-1", "Payments")
		w.WriteHeader(http.StatusNoContent)
	})

	req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/projects/p-1", http.NoBody)
	router.ServeHTTP(httptest.NewRecorder(), req)

	if len(recorder.metrics) != 1 {
		t.Fatalf("recorded %d requests, want 1", len(recorder.metrics))
	}
	got := recorder.metrics[0].Labels
	want := reqctx.LabelValues{OrgID: "org-1", OrgName: "Acme", UserID: "user-1", UserEmail: "a@example.com", ProjectID: "p-1", ProjectName: "Payments"}
	if got != want {
		t.Errorf("labels = %+v, want %+v", got, want)
	}
	if recorder.metrics[0].Route != "/projects/{projectId}" || recorder.metrics[0].Status != http.StatusNoContent {
		t.Errorf("route/status = %q/%d", recorder.metrics[0].Route, recorder.metrics[0].Status)
	}
}

func TestOTelRequestRecorder_DropHighCardinalityKeepsOnlyCoreCounter(t *testing.T) {
	recorder, err := NewOTelRequestRecorder(noop.NewMeterProvider(), true)
	if err != nil {
		t.Fatal(err)
	}
	if recorder.coreRequests == nil || recorder.latency != nil || recorder.requests != nil || recorder.duration != nil {
		t.Errorf("want only the core counter, got %+v", recorder)
	}
	recorder.RecordRequest(t.Context(), &RequestMetric{Method: "GET", CoreMethod: "GET", Status: 404})

	full, err := NewOTelRequestRecorder(noop.NewMeterProvider(), false)
	if err != nil {
		t.Fatal(err)
	}
	if full.latency == nil || full.requests == nil || full.duration == nil {
		t.Errorf("want every instrument, got %+v", full)
	}
	full.RecordRequest(t.Context(), &RequestMetric{Method: "GET", CoreMethod: "GET", Route: "/a/{id}", Status: 200})
}
