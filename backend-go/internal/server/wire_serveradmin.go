package server

import (
	instanceconfigservice "github.com/infisical/api/internal/domain/platform/instanceconfig/service"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	serveradminhandler "github.com/infisical/api/internal/domain/platform/serveradmin/handler"
	serveradminservice "github.com/infisical/api/internal/domain/platform/serveradmin/service"
	updatecheckservice "github.com/infisical/api/internal/domain/platform/updatecheck/service"
	"github.com/infisical/api/internal/platform/cron"
	"github.com/infisical/api/internal/platform/crypto/fips"
)

func init() {
	RegisterDomain(Domain{
		Name: "platform/serveradmin",
		// Built here rather than in Build: the services it reads are resolved once every Build has run.
		Mount: func(w *Wiring) {
			cfg := w.Infra.Config
			instanceConfig := Resolve[*instanceconfigservice.Service](w, InstanceConfigServiceName)
			handler := serveradminhandler.New(serveradminhandler.Deps{
				InstanceConfig: instanceConfig,
				AdminConsole:   instanceConfig,
				Authenticator:  w.Services.Platform.ApiAuthenticator,
				UpdateCheck:    Resolve[*updatecheckservice.Service](w, updateCheckServiceName),
				License:        Resolve[*licenseservice.Service](w, licenseServiceName),
				Cache:          Resolve[*serveradminservice.CacheInvalidation](w, serverAdminCacheServiceName),
				Cron:           Resolve[*cron.Manager](w, ProvidedCron),
				Telemetry:      serverAdminTelemetry{w: w},
				Instance: serveradminhandler.Instance{
					AllowCronJobTrigger: cfg.AllowCronJobTrigger,
					FipsEnabled: func() bool {
						enabled, err := fips.Enabled()
						return err == nil && enabled
					},
					MaintenanceMode:                        cfg.MaintenanceMode,
					DisableSecretScanning:                  cfg.DisableSecretScanning,
					KubernetesAutoFetchServiceAccountToken: cfg.KubernetesAutoFetchServiceAccountToken,
					ParamsFolderSecretDetectionEnabled:     cfg.ParamsFolderSecretDetectionEnabled,
					ClickhouseAuditLogEnabled:              cfg.IsClickHouseConfigured && cfg.ClickhouseAuditLogEnabled,
					InfraManagementEnabled:                 cfg.InternalInfraManagementEnabled,
					HasInstanceSetupToken:                  cfg.InstanceSetupToken != "",
					MaxSecretsPerBatchRequest:              cfg.MaxSecretsPerBatchRequest,
				},
			})
			w.Router.Route("/api/v1/admin", handler.Register)
		},
	})
}
