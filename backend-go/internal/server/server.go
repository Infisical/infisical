package server

import (
	"context"
	"fmt"
	"log/slog"
	"net/http"
	"net/netip"
	"os"
	"sync"
	"time"

	"github.com/go-chi/chi/v5"
	chimw "github.com/go-chi/chi/v5/middleware"
	"go.opentelemetry.io/otel"

	"github.com/infisical/api/internal/platform/config"
	"github.com/infisical/api/internal/platform/httpx"
	middlewares "github.com/infisical/api/internal/platform/httpx/middleware"
	"github.com/infisical/api/internal/platform/mail"
	"github.com/infisical/api/internal/platform/requestid"
	"github.com/infisical/api/internal/server/api"
)

// Server is the HTTP server for the Infisical API.
type Server struct {
	services *api.Services
	config   *config.Config
	logger   *slog.Logger
	router   http.Handler
	wiring   *Wiring

	trustedProxies []netip.Prefix
	writeError     func(http.ResponseWriter, *http.Request, error)
	// forwardWrites is set on a secondary instance.
	forwardWrites func(http.Handler) http.Handler
}

// NewServer creates a new HTTP server with chi routing.
func NewServer(ctx context.Context, infra *api.Infra, services *api.Services, cfg *config.Config, logger *slog.Logger) (*Server, error) {
	trustedProxies, err := middlewares.ParseTrustedProxies(os.Getenv("TRUSTED_PROXY_CIDRS")) // TODO(port): config
	if err != nil {
		return nil, err
	}

	writeError := httpx.NewErrorWriter(logger).Write
	var forwardWrites func(http.Handler) http.Handler
	if cfg.InfisicalPrimaryInstanceURL != "" {
		if forwardWrites, err = middlewares.ForwardWritesToPrimary(logger, cfg.InfisicalPrimaryInstanceURL, writeError); err != nil {
			return nil, err
		}
		logger.InfoContext(ctx, "Infisical primary instance is configured: "+cfg.InfisicalPrimaryInstanceURL)
	}

	router := chi.NewRouter()
	router.NotFound(middlewares.NotFound)
	router.MethodNotAllowed(middlewares.NotFound)
	if cfg.OTELTelemetryCollectionEnabled {
		// The global MeterProvider delegates to the SDK one the otel domain installs in its Build.
		// TODO(port): config. OTEL_DROP_HIGH_CARDINALITY_METERS is not in config.Config yet.
		dropHighCardinality := os.Getenv("OTEL_DROP_HIGH_CARDINALITY_METERS") == "true"
		recorder, err := middlewares.NewOTelRequestRecorder(otel.GetMeterProvider(), dropHighCardinality)
		if err != nil {
			return nil, fmt.Errorf("create API metrics instruments: %w", err)
		}
		router.Use(middlewares.APIMetrics(recorder, nil))
	}

	// Register domain routes
	api.RegisterPlatformRoutes(router, logger, services.Platform)
	api.RegisterSecretManagerRoutes(router, logger, services.Platform, services.SecretManager)
	wiring, err := registerDomainRoutes(ctx, router, logger, infra, services)
	if err != nil {
		return nil, err
	}

	handler, err := runModeRoutes(router)
	if err != nil {
		return nil, err
	}

	return &Server{
		services: services,
		config:   cfg,
		logger:   logger,
		router:   handler,
		wiring:   wiring,

		trustedProxies: trustedProxies,
		writeError:     writeError,
		forwardWrites:  forwardWrites,
	}, nil
}

// Listen starts the HTTP server.
func (s *Server) Listen(ctx context.Context, addr string, wg *sync.WaitGroup, errc chan error) {
	handler := s.router

	// Applied innermost first; a request passes through them bottom to top. The
	// order follows the hook registration order of backend/src/server/app.ts.
	handler = chimw.StripSlashes(handler)
	if s.forwardWrites != nil {
		handler = s.forwardWrites(handler)
	}
	handler = middlewares.Timeout(100 * time.Second)(handler)
	handler = middlewares.RequestMemoizer(handler)
	if s.config.MaintenanceMode {
		handler = middlewares.MaintenanceMode(s.writeError)(handler)
	}
	handler = middlewares.SecurityHeaders(handler)
	handler = middlewares.CORS(s.buildCORSConfig())(handler)
	handler = middlewares.ETag(handler)
	handler = middlewares.ResponsePolicyHeaders(handler)
	handler = middlewares.RealIP(s.trustedProxies)(handler)
	handler = requestLogger(handler, s.logger)
	handler = middlewares.Recoverer(s.logger)(handler)
	handler = requestid.Middleware(requestid.OriginPrefix(s.config.InfisicalCloud, s.config.InternalRegion))(handler)

	srv := &http.Server{
		Addr:              addr,
		Handler:           handler,
		ReadHeaderTimeout: 60 * time.Second,
	}

	wg.Go(func() {
		go func() {
			s.logger.InfoContext(ctx, "HTTP server listening", slog.String("addr", addr))
			errc <- srv.ListenAndServe()
		}()

		<-ctx.Done()
		s.logger.InfoContext(ctx, "shutting down HTTP server", slog.String("addr", addr))

		shutdownCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()

		if err := srv.Shutdown(shutdownCtx); err != nil {
			s.logger.ErrorContext(ctx, "HTTP server shutdown error", slog.Any("error", err))
		}
		stopDomains(shutdownCtx)
	})
}

type statusRecorder struct {
	http.ResponseWriter
	statusCode int
}

func (r *statusRecorder) WriteHeader(code int) {
	r.statusCode = code
	r.ResponseWriter.WriteHeader(code)
}

func requestLogger(next http.Handler, logger *slog.Logger) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		recorder := &statusRecorder{ResponseWriter: w, statusCode: http.StatusOK}
		next.ServeHTTP(recorder, r)
		logger.InfoContext(r.Context(), "request completed",
			slog.String("reqId", requestid.FromContext(r.Context())),
			slog.String("method", r.Method),
			slog.String("path", r.URL.Path),
			slog.Int("statusCode", recorder.statusCode),
			slog.String("duration", time.Since(start).String()),
			slog.String("remote", r.RemoteAddr),
		)
	})
}

// buildCORSConfig mirrors the @fastify/cors options of backend/src/server/app.ts.
func (s *Server) buildCORSConfig() *middlewares.CORSConfig {
	cfg := &middlewares.CORSConfig{
		SiteURL:        s.config.SiteURL,
		AllowedHeaders: s.config.ParsedCORSAllowedHeaders,
	}
	if len(s.config.ParsedCORSAllowedOrigins) > 0 {
		cfg.AllowedOrigins = append(cfg.AllowedOrigins, s.config.ParsedCORSAllowedOrigins...)
		if s.config.SiteURL != "" {
			cfg.AllowedOrigins = append(cfg.AllowedOrigins, s.config.SiteURL)
		}
	}
	return cfg
}

// VerifySMTP reports whether the SMTP server accepts a connection with the configured settings.
func (s *Server) VerifySMTP(ctx context.Context) bool {
	return Resolve[mail.Mailer](s.wiring, Mailer).Verify(ctx)
}
