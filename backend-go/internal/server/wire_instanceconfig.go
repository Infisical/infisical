package server

import (
	"context"
	"os"
	"strings"

	"github.com/infisical/api/internal/domain/platform/instanceconfig/models"
	instanceconfigservice "github.com/infisical/api/internal/domain/platform/instanceconfig/service"
	instanceconfigstore "github.com/infisical/api/internal/domain/platform/instanceconfig/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// InstanceConfigServiceName is the name other domains resolve the instance configuration service by:
// Resolve[*instanceconfigservice.Service](w, InstanceConfigServiceName).
const InstanceConfigServiceName = "platform/instanceconfig"

func init() {
	RegisterDomain(Domain{
		Name: InstanceConfigServiceName,
		Build: func(ctx context.Context, w *Wiring) error {
			svc := instanceconfigservice.New(ctx, w.Logger, &instanceconfigservice.Deps{
				Tx: pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) instanceconfigservice.Stores {
					return instanceconfigservice.Stores{Config: instanceconfigstore.NewPostgres(c)}
				}),
				Store:      instanceconfigstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Cache:      instanceconfigstore.NewCache(w.Infra.KeyStore),
				RootKey:    w.Services.Platform.KMS,
				ProcessEnv: processEnvSnapshot(),
			})
			if err := svc.EnsureCreated(ctx, w.Infra.Config.FipsEnabled); err != nil {
				return err
			}
			Provide(w, InstanceConfigServiceName, svc)
			w.Services.Platform.ApiAuthenticator.SetInstanceAdmins(svc)
			return nil
		},
	})
}

func processEnvSnapshot() models.ProcessEnv {
	env := models.ProcessEnv{}
	for _, entry := range os.Environ() {
		if key, value, ok := strings.Cut(entry, "="); ok {
			env[key] = value
		}
	}
	return env
}
