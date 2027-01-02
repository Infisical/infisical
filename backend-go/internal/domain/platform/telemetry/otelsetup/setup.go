// Package otelsetup installs the OpenTelemetry meter provider the backend's metrics export through.
package otelsetup

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promhttp"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/exporters/otlp/otlpmetric/otlpmetrichttp"
	otelprometheus "go.opentelemetry.io/otel/exporters/prometheus"
	"go.opentelemetry.io/otel/sdk/instrumentation"
	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
	"go.opentelemetry.io/otel/sdk/metric/metricdata"
	"go.opentelemetry.io/otel/sdk/resource"
)

const (
	ExportTypePrometheus = "prometheus"
	ExportTypeOTLP       = "otlp"

	// PrometheusAddr is where the Node backend's Prometheus exporter listens; scrape configs point at it.
	PrometheusAddr = ":9464"
)

var ErrInvalidExportType = errors.New("Invalid OTEL export type")

type Config struct {
	// ExportType is OTEL_EXPORT_TYPE: "prometheus" or "otlp".
	ExportType string
	// OTLP settings apply to the "otlp" export type only.
	OTLPEndpoint     string
	OTLPUsername     string
	OTLPPassword     string
	OTLPPushInterval time.Duration
	// PrometheusAddr overrides where the scrape endpoint listens; "" means PrometheusAddr.
	PrometheusAddr string

	// ServiceVersion is INFISICAL_PLATFORM_VERSION and GitCommitSHA is DD_GIT_COMMIT_SHA; "" reports "unknown".
	ServiceVersion string
	GitCommitSHA   string
	// DropHighCardinalityMeters is OTEL_DROP_HIGH_CARDINALITY_METERS.
	DropHighCardinalityMeters bool
}

// Telemetry is the installed meter provider.
type Telemetry struct {
	provider   *sdkmetric.MeterProvider
	prometheus *http.Server
	// PrometheusAddr is the address the scrape endpoint bound; "" unless exporting to Prometheus.
	PrometheusAddr string
}

// Install builds the meter provider, makes it the global one and starts exporting. The caller
// shuts it down to flush the last interval.
func Install(ctx context.Context, logger *slog.Logger, cfg Config) (*Telemetry, error) {
	otel.SetErrorHandler(otel.ErrorHandlerFunc(func(err error) {
		logger.WarnContext(ctx, "OpenTelemetry error", slog.Any("error", err))
	}))

	telemetry := &Telemetry{}
	var reader sdkmetric.Reader
	switch cfg.ExportType {
	case ExportTypePrometheus:
		registry := prometheus.NewRegistry()
		exporter, err := otelprometheus.New(otelprometheus.WithRegisterer(registry))
		if err != nil {
			return nil, fmt.Errorf("otelsetup: prometheus exporter: %w", err)
		}
		reader = exporter
		addr := cfg.PrometheusAddr
		if addr == "" {
			addr = PrometheusAddr
		}
		listener, err := (&net.ListenConfig{}).Listen(ctx, "tcp", addr)
		if err != nil {
			return nil, fmt.Errorf("otelsetup: prometheus listener: %w", err)
		}
		mux := http.NewServeMux()
		mux.Handle("/metrics", promhttp.HandlerFor(registry, promhttp.HandlerOpts{}))
		telemetry.prometheus = &http.Server{Handler: mux, ReadHeaderTimeout: 10 * time.Second}
		telemetry.PrometheusAddr = listener.Addr().String()
		go func() {
			if err := telemetry.prometheus.Serve(listener); err != nil && !errors.Is(err, http.ErrServerClosed) {
				logger.ErrorContext(ctx, "Prometheus metrics endpoint stopped", slog.Any("error", err))
			}
		}()
	case ExportTypeOTLP:
		credentials := base64.StdEncoding.EncodeToString([]byte(cfg.OTLPUsername + ":" + cfg.OTLPPassword))
		exporter, err := otlpmetrichttp.New(ctx,
			otlpmetrichttp.WithEndpointURL(cfg.OTLPEndpoint+"/v1/metrics"),
			otlpmetrichttp.WithHeaders(map[string]string{"Authorization": "Basic " + credentials}),
			otlpmetrichttp.WithTemporalitySelector(func(sdkmetric.InstrumentKind) metricdata.Temporality {
				return metricdata.DeltaTemporality
			}))
		if err != nil {
			return nil, fmt.Errorf("otelsetup: otlp exporter: %w", err)
		}
		reader = sdkmetric.NewPeriodicReader(exporter, sdkmetric.WithInterval(cfg.OTLPPushInterval))
	default:
		return nil, ErrInvalidExportType
	}

	telemetry.provider = sdkmetric.NewMeterProvider(
		sdkmetric.WithResource(serviceResource(cfg)),
		sdkmetric.WithReader(reader),
		sdkmetric.WithCardinalityLimit(cardinalityLimit),
		sdkmetric.WithView(views(cfg.DropHighCardinalityMeters)...),
	)
	otel.SetMeterProvider(telemetry.provider)
	return telemetry, nil
}

// Shutdown flushes what has not been exported and stops the scrape endpoint.
func (t *Telemetry) Shutdown(ctx context.Context) error {
	err := t.provider.Shutdown(ctx)
	if t.prometheus != nil {
		err = errors.Join(err, t.prometheus.Shutdown(ctx))
	}
	return err
}

func serviceResource(cfg Config) *resource.Resource {
	orUnknown := func(value string) string {
		if value == "" {
			return "unknown"
		}
		return value
	}
	// Plain keys rather than a semconv schema URL: merging two schema versions fails, and the
	// default resource's version moves with the SDK.
	described := resource.NewSchemaless(
		attribute.String("service.name", "infisical-core"),
		attribute.String("service.version", orUnknown(cfg.ServiceVersion)),
		attribute.String("git.commit.sha", orUnknown(cfg.GitCommitSHA)),
	)
	merged, err := resource.Merge(resource.Default(), described)
	if err != nil {
		return described
	}
	return merged
}

func views(dropHighCardinalityMeters bool) []sdkmetric.View {
	allowOnly := func(meterName string, attributes []string) sdkmetric.View {
		keys := make([]attribute.Key, len(attributes))
		for i, name := range attributes {
			keys[i] = attribute.Key(name)
		}
		return sdkmetric.NewView(
			sdkmetric.Instrument{Scope: instrumentationScope(meterName)},
			sdkmetric.Stream{AttributeFilter: attribute.NewAllowKeysFilter(keys...)},
		)
	}
	all := []sdkmetric.View{allowOnly(CoreMeterName, coreMeterAttributes), allowOnly(HTTPMeterName, httpMeterAttributes)}
	if dropHighCardinalityMeters {
		for _, meterName := range highCardinalityMeterNames {
			all = append(all, sdkmetric.NewView(
				sdkmetric.Instrument{Scope: instrumentationScope(meterName)},
				sdkmetric.Stream{Aggregation: sdkmetric.AggregationDrop{}},
			))
		}
	}
	return all
}

func instrumentationScope(meterName string) instrumentation.Scope {
	return instrumentation.Scope{Name: meterName}
}
