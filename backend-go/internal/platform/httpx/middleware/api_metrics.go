package middlewares

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/infisical/api/internal/platform/httpx/reqctx"
)

// RequestMetric is one finished API request, as backend/src/server/plugins/api-metrics.ts records it.
type RequestMetric struct {
	// Method is the request method as sent. CoreMethod is the bounded label
	// ("_OTHER" for a method OpenTelemetry does not know).
	Method     string
	CoreMethod string
	// Route is the route template, never the raw path, so it stays low-cardinality. Empty when no route matched.
	Route     string
	Status    int
	Elapsed   time.Duration
	IP        string
	UserAgent string
	// Labels is what authentication and the handler recorded about the caller.
	Labels reqctx.LabelValues
}

// RequestRecorder turns finished requests into metrics. The TS instruments are
// infisical.core.http.request.count (bounded labels: CoreMethod, Route or
// "unknown", Status) and, behind the high-cardinality gate, API_latency,
// infisical.http.server.request.count and infisical.http.server.request.duration,
// which also carry the actor, organization and project in Labels.
type RequestRecorder interface {
	RecordRequest(ctx context.Context, metric *RequestMetric)
}

var knownMethods = map[string]bool{
	"GET": true, "HEAD": true, "POST": true, "PUT": true, "DELETE": true,
	"CONNECT": true, "OPTIONS": true, "TRACE": true, "PATCH": true, "QUERY": true,
}

// NormalizeMethod mirrors the KNOWN_METHODS of @opentelemetry/instrumentation-http, so labels join with its metrics.
func NormalizeMethod(method string) string {
	if method == "" {
		return http.MethodGet
	}
	if upper := strings.ToUpper(method); knownMethods[upper] {
		return upper
	}
	return "_OTHER"
}

type statusWriter struct {
	passthrough
	status int
}

func (w *statusWriter) WriteHeader(status int) {
	if w.status == 0 {
		w.status = status
	}
	w.ResponseWriter.WriteHeader(status)
}

func (w *statusWriter) Write(p []byte) (int, error) {
	if w.status == 0 {
		w.status = http.StatusOK
	}
	return w.ResponseWriter.Write(p)
}

// APIMetrics records every request after its response is written. isStaticAsset
// excludes frontend asset traffic, which would make Route unbounded.
//
// It must wrap the chi router from inside a chi route context (router.Use), so
// the matched route pattern is known once the handler returns.
func APIMetrics(recorder RequestRecorder, isStaticAsset func(*http.Request) bool) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			start := time.Now()
			sw := &statusWriter{passthrough: passthrough{w}}
			ctx, labels := reqctx.WithLabels(r.Context())
			r = r.WithContext(ctx)
			next.ServeHTTP(sw, r)

			if isStaticAsset != nil && isStaticAsset(r) {
				return
			}
			status := sw.status
			if status == 0 {
				status = http.StatusOK
			}
			route := ""
			if rctx := chi.RouteContext(r.Context()); rctx != nil {
				route = rctx.RoutePattern()
			}
			client := reqctx.ClientFrom(r.Context())
			recorder.RecordRequest(r.Context(), &RequestMetric{
				Method: r.Method, CoreMethod: NormalizeMethod(r.Method), Route: route, Status: status,
				Elapsed: time.Since(start), IP: client.IP, UserAgent: client.UserAgent, Labels: labels.Snapshot(),
			})
		})
	}
}
