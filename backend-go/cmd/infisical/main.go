package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"sync"
	"syscall"

	"github.com/infisical/api/internal/ee/services/hsm"
	"github.com/infisical/api/internal/ee/services/license"
	"github.com/infisical/api/internal/platform/bootstrap"
	"github.com/infisical/api/internal/platform/config"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/logutil"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/migrate"
	"github.com/infisical/api/internal/platform/pg/schema"
	"github.com/infisical/api/internal/platform/queue"
	redisdb "github.com/infisical/api/internal/platform/redis"
	"github.com/infisical/api/internal/server"
	"github.com/infisical/api/internal/server/api"
	"github.com/redis/go-redis/v9"
)

func main() {
	// Setup structured JSON logger with context enrichment (e.g. request ID).
	logger := slog.New(logutil.NewContextHandler(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{
		Level: config.GetConfiguredSlogLevel(),
	}))).With(slog.String("from", "go-sidecar"))
	slog.SetDefault(logger)

	// Load configuration.
	cfg, err := config.LoadConfig()
	if err != nil {
		var validationErr *config.ValidationError
		if errors.As(err, &validationErr) {
			logger.ErrorContext(context.Background(), "invalid environment variables")
			for _, issue := range validationErr.Issues {
				logger.ErrorContext(context.Background(), "  "+issue)
			}
		} else {
			logger.ErrorContext(context.Background(), "failed to load config", slog.Any("error", err))
		}
		os.Exit(1)
	}

	if err := run(cfg, logger); err != nil {
		os.Exit(1)
	}
}

func run(cfg *config.Config, logger *slog.Logger) error {
	ctx := context.Background()

	// Connect to database.
	db, err := pg.NewPostgresDB(ctx, cfg.DBConnectionURI, cfg.DBRootCert, cfg.DBReadReplicas)
	if err != nil {
		logger.ErrorContext(ctx, "failed to initialize database", slog.Any("error", err))
		return err
	}
	defer db.Close()

	dbReport := bootstrap.CheckDBConnection(ctx, db)
	dbReport.PrintReport(logger)

	// TODO(port): config-env. INFISICAL_RUN_MODES is not in config.Config yet.
	runModes, err := bootstrap.ParseRunModes(os.Getenv("INFISICAL_RUN_MODES"))
	if err != nil {
		logger.ErrorContext(ctx, "invalid environment", slog.Any("error", err))
		return err
	}

	if err := runMigrations(ctx, cfg, logger, db, runModes); err != nil {
		logger.ErrorContext(ctx, "Boot up migration failed", slog.Any("error", err))
		return err
	}

	// Connect to Redis.
	redisClient, err := redisdb.NewNamedClient(cfg, logger, "main")
	if err != nil {
		logger.ErrorContext(ctx, "failed to initialize redis", slog.Any("error", err))
		return err
	}
	defer errutil.DeferErr(ctx, redisClient.Close, "closing redis")

	redisReadReplicas, err := redisdb.NewReadReplicaClients(cfg)
	if err != nil {
		logger.ErrorContext(ctx, "failed to initialize redis read replicas", slog.Any("error", err))
		return err
	}
	for _, replica := range redisReadReplicas {
		defer errutil.DeferErr(ctx, replica.Close, "closing redis read replica")
	}

	// Initialize KeyStore and Queue.
	ks := keystore.NewKeyStoreWithOptions(redisClient, keystore.Options{
		ReadReplicas: redisReadReplicas,
		PgCounters:   keystore.NewPgKeyValueStore(db, logger),
	})
	queueSvc := queue.NewService(ctx, logger, redisClient)
	defer errutil.DeferErr(ctx, queueSvc.Close, "closing queue")

	// Initialize License service early (needed for HSM license check).
	licenseSvc := license.NewService(ctx, logger, &license.Deps{
		Config:   cfg,
		DB:       db,
		KeyStore: ks,
	})
	defer licenseSvc.Close()

	// Initialize HSM if configured.
	var hsmSvc *hsm.Service
	if cfg.IsHsmConfigured {
		hsmService, hsmErr := hsm.NewService(hsm.Config{
			LibPath:  cfg.HSMLibPath,
			Slot:     cfg.HSMSlot,
			Pin:      cfg.HSMPin,
			KeyLabel: cfg.HSMKeyLabel,
		})
		if hsmErr != nil {
			logger.ErrorContext(ctx, "failed to initialize HSM", slog.Any("error", hsmErr))
			return hsmErr
		}
		defer errutil.DeferErr(ctx, hsmService.Close, "closing HSM")

		features := licenseSvc.GetOnPremFeatures()
		if err := hsmService.StartService(features.HSM); err != nil {
			logger.ErrorContext(ctx, "failed to start HSM service", slog.Any("error", err))
			return err
		}
		logger.InfoContext(ctx, "HSM service started")
		hsmSvc = hsmService
	}

	infra := &api.Infra{
		Logger:   logger,
		Config:   cfg,
		DB:       db,
		Redis:    redisClient,
		License:  licenseSvc,
		KeyStore: ks,
		Queue:    queueSvc,
	}
	// A nil *hsm.Service stored in the interface field would read as a configured HSM.
	if hsmSvc != nil {
		infra.HSM = hsmSvc
	}
	services, cleanup, err := api.NewServices(ctx, infra)
	if err != nil {
		logger.ErrorContext(ctx, "failed to initialize services", slog.Any("error", err))
		return err
	}
	defer cleanup()

	// Create server.
	srv, err := server.NewServer(ctx, infra, services, cfg, logger)
	if err != nil {
		logger.ErrorContext(ctx, "failed to build server", slog.Any("error", err))
		return err
	}

	welcome := bootstrap.Check(ctx, &bootstrap.CheckOptions{
		Out:    os.Stdout,
		Logger: logger,
		DB:     db.Primary(),
		Redis:  redisPinger{redisClient},
		VerifySMTP: func(ctx context.Context) error {
			return bootstrap.VerifySMTP(ctx, &bootstrap.SMTPSettings{
				Host: cfg.SMTPHost, Port: cfg.SMTPPort,
				Username: cfg.SMTPUsername, Password: cfg.SMTPPassword,
				IgnoreTLS: cfg.SMTPIgnoreTLS, RequireTLS: cfg.SMTPRequireTLS,
				TLSRejectUnauthorized: cfg.SMTPTLSRejectUnauthorized,
				CustomCACert:          cfg.SMTPCustomCACert,
			})
		},
		DevelopmentMode:   cfg.IsDevelopmentMode,
		RedisSentinelMode: cfg.IsRedisSentinelMode,
		SMTPHost:          cfg.SMTPHost,
		SMTPPort:          cfg.SMTPPort,
		SiteURL:           cfg.SiteURL,
		Port:              cfg.Port,
	})

	// Create error channel for signal handling and server errors.
	// Buffered to prevent blocking if multiple senders (signal, queue, HTTP) fire after first receive.
	errc := make(chan error, 4)

	// Setup interrupt handler.
	go func() {
		c := make(chan os.Signal, 1)
		signal.Notify(c, syscall.SIGINT, syscall.SIGTERM)
		errc <- fmt.Errorf("%s", <-c)
	}()

	var wg sync.WaitGroup
	ctx, cancel := context.WithCancel(ctx)

	// An api-only instance enqueues work and leaves consuming it to the worker instances.
	if runModes.Workers() {
		wg.Go(func() {
			if err := queueSvc.Start(queue.ServerConfig{Concurrency: 10}); err != nil {
				logger.ErrorContext(ctx, "queue worker error", slog.Any("error", err))
				errc <- err
			}
		})
	}

	if err := welcome(ctx); err != nil {
		logger.ErrorContext(ctx, "failed to read instance settings", slog.Any("error", err))
		cancel()
		return err
	}

	// Start HTTP server.
	srv.Listen(ctx, cfg.Addr(), &wg, errc)

	// Wait for signal.
	logger.InfoContext(ctx, "exiting", slog.Any("reason", <-errc))

	// Send cancellation signal to server goroutines.
	cancel()
	wg.Wait()

	logger.InfoContext(ctx, "server stopped")
	return nil
}

// runMigrations brings the schema up to date before anything reads it, as
// runMigrations does in backend/src/main.ts.
func runMigrations(ctx context.Context, cfg *config.Config, logger *slog.Logger, db pg.DB, runModes bootstrap.RunModes) error {
	opts := &migrate.Options{
		Logger:                     logger,
		Application:                db.Primary(),
		Baseline:                   schema.Baseline(),
		KnexMigrations:             schema.KnexMigrations(),
		Production:                 cfg.NodeEnv == config.NodeEnvProduction,
		PlatformVersion:            cfg.InfisicalPlatformVersion,
		WorkerOnly:                 !runModes.API(),
		GenerateSanitizedSchema:    cfg.GenerateSanitizedSchema,
		SanitizedSchemaRole:        cfg.SanitizedSchemaRole,
		FailOnSanitizedSchemaError: os.Getenv("FAIL_ON_SANITIZED_SCHEMA_ERROR") == "true",
	}
	if cfg.AuditLogsDBConnectionURI != "" {
		auditLogDB, err := pg.NewPostgresDB(ctx, cfg.AuditLogsDBConnectionURI, cfg.AuditLogsDBRootCert, nil)
		if err != nil {
			return fmt.Errorf("connecting to the audit log database: %w", err)
		}
		defer auditLogDB.Close()
		opts.AuditLog = auditLogDB.Primary()
	}
	return migrate.Run(ctx, opts)
}

type redisPinger struct{ client redis.UniversalClient }

func (p redisPinger) Ping(ctx context.Context) error { return p.client.Ping(ctx).Err() }
