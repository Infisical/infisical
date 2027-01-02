package server

import (
	"context"
	"time"

	instanceconfigservice "github.com/infisical/api/internal/domain/platform/instanceconfig/service"
	"github.com/infisical/api/internal/domain/platform/instancedeployment/clients"
	instancedeploymenthandler "github.com/infisical/api/internal/domain/platform/instancedeployment/handler"
	instancedeploymentservice "github.com/infisical/api/internal/domain/platform/instancedeployment/service"
	"github.com/infisical/api/internal/platform/crypto/fips"
)

func init() {
	var svc *instancedeploymentservice.Service
	RegisterDomain(Domain{
		Name: "platform/instancedeployment",
		Build: func(ctx context.Context, w *Wiring) error {
			fipsEnabled := func() bool {
				enabled, err := fips.Enabled()
				return err == nil && enabled
			}
			svc = instancedeploymentservice.New(ctx, w.Logger, &instancedeploymentservice.Deps{
				AwsIdentity: clients.NewSTS(w.Logger, fipsEnabled),
				Now:         time.Now,
				IsTestMode:  w.Infra.Config.IsTestMode,
			})
			return nil
		},
		Mount: func(w *Wiring) {
			config := Resolve[*instanceconfigservice.Service](w, InstanceConfigServiceName)
			w.Router.Route("/api/v1/instance", instancedeploymenthandler.New(config, svc).Register)
		},
	})
}
