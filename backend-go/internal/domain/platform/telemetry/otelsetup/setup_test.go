package otelsetup_test

import (
	"context"
	"encoding/base64"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/metric"

	"github.com/infisical/api/internal/domain/platform/telemetry/otelsetup"
)

func install(t *testing.T, cfg otelsetup.Config) *otelsetup.Telemetry {
	t.Helper()
	telemetry, err := otelsetup.Install(t.Context(), slog.New(slog.DiscardHandler), cfg)
	if err != nil {
		t.Fatalf("Install: %v", err)
	}
	t.Cleanup(func() { _ = telemetry.Shutdown(context.Background()) })
	return telemetry
}

func scrape(t *testing.T, telemetry *otelsetup.Telemetry) string {
	t.Helper()
	res, err := (&http.Client{Timeout: 5 * time.Second}).Get("http://" + telemetry.PrometheusAddr + "/metrics")
	if err != nil {
		t.Fatalf("scrape: %v", err)
	}
	defer res.Body.Close()
	body, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatalf("read scrape: %v", err)
	}
	return string(body)
}

func count(t *testing.T, meterName, name string, attributes ...attribute.KeyValue) {
	t.Helper()
	counter, err := otel.Meter(meterName).Int64Counter(name)
	if err != nil {
		t.Fatalf("counter %s: %v", name, err)
	}
	counter.Add(t.Context(), 1, metric.WithAttributes(attributes...))
}

func TestInstall_UnknownExportTypeIsRefused(t *testing.T) {
	_, err := otelsetup.Install(t.Context(), slog.New(slog.DiscardHandler), otelsetup.Config{ExportType: "statsd"})
	if !errors.Is(err, otelsetup.ErrInvalidExportType) {
		t.Fatalf("err = %v, want ErrInvalidExportType", err)
	}
}

func TestInstall_PrometheusServesCoreMetricsWithAllowedAttributesOnly(t *testing.T) {
	telemetry := install(t, otelsetup.Config{ExportType: otelsetup.ExportTypePrometheus, PrometheusAddr: "127.0.0.1:0", ServiceVersion: "v1.2.3"})

	count(t, otelsetup.CoreMeterName, "test.core.count",
		attribute.String("queue.name", "audit-log"), attribute.String("org.id", "org-1"))
	body := scrape(t, telemetry)

	if !strings.Contains(body, `queue_name="audit-log"`) {
		t.Errorf("allowed attribute missing from scrape:\n%s", body)
	}
	if strings.Contains(body, "org-1") {
		t.Error("an attribute outside the allow list was exported")
	}
	if !strings.Contains(body, `service_name="infisical-core"`) || !strings.Contains(body, `service_version="v1.2.3"`) {
		t.Errorf("resource attributes missing from scrape:\n%s", body)
	}
}

func TestInstall_HighCardinalityMetersAreKeptUnlessDropped(t *testing.T) {
	for _, drop := range []bool{false, true} {
		telemetry := install(t, otelsetup.Config{ExportType: otelsetup.ExportTypePrometheus, PrometheusAddr: "127.0.0.1:0", DropHighCardinalityMeters: drop})
		count(t, "API", "test.api.count", attribute.String("org.id", "org-1"))
		count(t, otelsetup.CoreMeterName, "test.kept.count")
		body := scrape(t, telemetry)

		if exported := strings.Contains(body, "test_api_count"); exported == drop {
			t.Errorf("drop=%v: API meter exported = %v", drop, exported)
		}
		if !strings.Contains(body, "test_kept_count") {
			t.Errorf("drop=%v: the core meter was not exported", drop)
		}
		_ = telemetry.Shutdown(context.Background())
	}
}

func TestInstall_OTLPPushesToTheCollectorWithBasicAuth(t *testing.T) {
	type push struct{ path, authorization, contentType string }
	pushes := make(chan push, 8)
	collector := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		pushes <- push{r.URL.Path, r.Header.Get("Authorization"), r.Header.Get("Content-Type")}
		w.Header().Set("Content-Type", "application/x-protobuf")
	}))
	defer collector.Close()

	install(t, otelsetup.Config{
		ExportType: otelsetup.ExportTypeOTLP, OTLPEndpoint: collector.URL,
		OTLPUsername: "collector", OTLPPassword: "s3cret", OTLPPushInterval: 20 * time.Millisecond,
	})
	count(t, otelsetup.CoreMeterName, "test.pushed.count")

	select {
	case got := <-pushes:
		want := push{"/v1/metrics", "Basic " + base64.StdEncoding.EncodeToString([]byte("collector:s3cret")), "application/x-protobuf"}
		if got != want {
			t.Errorf("push = %+v, want %+v", got, want)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("nothing was pushed to the collector")
	}
}
