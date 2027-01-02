package server

import (
	"context"
	"errors"
	"os"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/platform/bootstrap"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/requestid"
	"github.com/infisical/api/internal/platform/webui"
)

func init() {
	RegisterDomain(Domain{
		Name: "platform/webui",
		Build: func(_ context.Context, w *Wiring) error {
			cfg := w.Infra.Config
			// TODO(port): config-env. INFISICAL_RUN_MODES is not in config.Config yet.
			runModes, err := bootstrap.ParseRunModes(os.Getenv("INFISICAL_RUN_MODES"))
			if err != nil {
				return err
			}
			if !runModes.API() {
				return nil
			}
			return webui.Mount(w.Router.Mux(), &webui.Options{
				Logger: w.Logger,
				RuntimeEnv: webui.RuntimeEnv{
					CaptchaSiteKey:            cfg.CaptchaSiteKey,
					PosthogAPIKey:             cfg.PosthogProjectAPIKey,
					IntercomID:                cfg.IntercomID,
					TelemetryCapturingEnabled: cfg.TelemetryEnabled,
					CDNHost:                   cfg.CDNHost,
				},
				Standalone: cfg.StandaloneMode,
				Build:      webui.Build(),
				Index: webui.IndexOptions{
					CDNHost: cfg.CDNHost,
					// TODO(port): platform-config. TS isCloud is LICENSE_SERVER_V2_SERVICE_KEY being set; config.IsCloud reads another variable.
					IsCloud: os.Getenv("LICENSE_SERVER_V2_SERVICE_KEY") != "",
				},
				Storage:   instanceStorageHostnames{db: w.Infra.DB},
				RequestID: requestid.FromContext,
			})
		},
	})
}

// instanceStorageHostnames reads allowedStorageHostnames from the instance settings row.
// TODO(port): instance-config. Replace with instanceConfigService.getSettings, which caches the row.
type instanceStorageHostnames struct{ db pg.DB }

func (s instanceStorageHostnames) AllowedStorageHostnames(ctx context.Context) ([]string, error) {
	var hostnames []string
	err := s.db.Replica().QueryRow(ctx,
		`SELECT "allowedStorageHostnames" FROM super_admin WHERE id = '00000000-0000-0000-0000-000000000000'`,
	).Scan(&hostnames)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load instance settings").WithErrf("instanceStorageHostnames: %w", err)
	}
	return hostnames, nil
}
