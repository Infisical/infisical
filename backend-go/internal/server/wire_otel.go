package server

import (
	"context"
	"log/slog"
	"os"
	"time"

	"github.com/infisical/api/internal/domain/platform/telemetry/otelsetup"
)

func init() {
	RegisterDomain(Domain{
		Name: "platform/otel",
		Build: func(ctx context.Context, w *Wiring) error {
			cfg := w.Infra.Config
			if !cfg.OTELTelemetryCollectionEnabled {
				return nil
			}
			w.Logger.InfoContext(ctx, "Initializing telemetry instrumentation")
			telemetry, err := otelsetup.Install(ctx, w.Logger, otelsetup.Config{
				ExportType:       cfg.OTELExportType,
				OTLPEndpoint:     cfg.OTELExportOTLPEndpoint,
				OTLPUsername:     cfg.OTELCollectorBasicAuthUsername,
				OTLPPassword:     cfg.OTELCollectorBasicAuthPassword,
				OTLPPushInterval: time.Duration(cfg.OTELOTLPPushInterval) * time.Millisecond,
				ServiceVersion:   cfg.InfisicalPlatformVersion,
				// TODO(port): config. Neither variable is in the shared config yet.
				GitCommitSHA:              os.Getenv("DD_GIT_COMMIT_SHA"),
				DropHighCardinalityMeters: os.Getenv("OTEL_DROP_HIGH_CARDINALITY_METERS") == "true",
			})
			if err != nil {
				return err
			}
			// The server has no shutdown hook for domains, so the last interval is flushed when ctx ends.
			go func() {
				<-ctx.Done()
				flushCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
				defer cancel()
				if err := telemetry.Shutdown(flushCtx); err != nil {
					w.Logger.WarnContext(flushCtx, "Failed to flush telemetry on shutdown", slog.Any("error", err))
				}
			}()
			return nil
		},
		Mount: func(*Wiring) {},
	})
}
