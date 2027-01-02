package server

import (
	"context"
	"os"
	"time"

	licensepolicy "github.com/infisical/api/internal/domain/platform/license/policy"
	updatecheckservice "github.com/infisical/api/internal/domain/platform/updatecheck/service"
	"github.com/infisical/api/internal/platform/egress"
)

// updateCheckServiceName resolves the update check: Resolve[*updatecheckservice.Service]. The admin
// config route reads AvailableUpdateVersion and the gateway routes read CLIReleases.
const updateCheckServiceName = "platform/updatecheck"

const updateCheckTimeout = 10 * time.Second

func init() {
	RegisterDomain(Domain{
		Name: updateCheckServiceName,
		Build: func(ctx context.Context, w *Wiring) error {
			cfg := w.Infra.Config
			// Build order is undefined, so the license key is read from the config rather than from
			// the license service.
			keyConfig := licensepolicy.ReadLicenseKeyConfig(cfg.LicenseKey, cfg.LicenseKeyOffline)
			svc := updatecheckservice.New(ctx, w.Logger, &updatecheckservice.Deps{
				KeyStore: w.Infra.KeyStore,
				HTTP:     egress.Policy{}.HTTPClient(updateCheckTimeout),
				Config: updatecheckservice.Config{
					IsInfisicalCloud: cfg.InfisicalCloud, IsCloud: cfg.IsCloud,
					// TODO(port): config. DISABLE_UPDATE_CHECK is not in the shared config yet.
					Disabled:          envBool("DISABLE_UPDATE_CHECK"),
					HasOfflineLicense: keyConfig.IsOffline(),
					PlatformVersion:   cfg.InfisicalPlatformVersion,
				},
			})
			Provide(w, updateCheckServiceName, svc)
			if svc.Enabled() {
				go svc.RefreshMissing(ctx)
				go dailyAtMidnightUTC(ctx, func(ctx context.Context) {
					if oncePerRun(ctx, w.Infra.KeyStore, "instance-update-check") {
						svc.Refresh(ctx)
					}
				})
			}
			return nil
		},
		Mount: func(*Wiring) {},
	})
}

// envBool reads a zodStrBool environment variable: only "true" is true.
func envBool(name string) bool { return os.Getenv(name) == "true" }
