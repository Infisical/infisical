package server

import (
	"context"
	"log/slog"
	"time"

	"github.com/google/uuid"

	alertservice "github.com/infisical/api/internal/domain/platform/alerting/service"
	alertstore "github.com/infisical/api/internal/domain/platform/alerting/store"

	datasourcehandler "github.com/infisical/api/internal/domain/secretscanning/datasource/handler"
	datasourcemodels "github.com/infisical/api/internal/domain/secretscanning/datasource/models"
	datasourceservice "github.com/infisical/api/internal/domain/secretscanning/datasource/service"
	datasourcestore "github.com/infisical/api/internal/domain/secretscanning/datasource/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *datasourcehandler.Handler
	RegisterDomain(Domain{
		Name: "secretscanning/datasource",
		Build: func(ctx context.Context, w *Wiring) error {
			svc := datasourceservice.New(ctx, w.Logger, &datasourceservice.Deps{
				Store:      datasourcestore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Permission: secretScanningPermission{w.Services.Platform.Permission},
				Plan:       secretScanningPlan{w},
				Projects:   secretScanningProjects{w},
				Tx:         pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) datasourcestore.Store { return datasourcestore.NewPostgres(c) }),
				Locks:      secretScanningDataSourceLocks{keyStore: w.Infra.KeyStore, logger: w.Logger},
				Alerts:     secretScanningAlerts{w},
			})
			handler = datasourcehandler.New(svc, w.Services.Platform.AuditLog)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v2/secret-scanning", func(r *route.Router) { handler.Register(r) })
			for _, typ := range []datasourcemodels.Type{datasourcemodels.TypeGitHub, datasourcemodels.TypeGitLab, datasourcemodels.TypeBitbucket} {
				w.Router.Route("/api/v2/secret-scanning/data-sources/"+string(typ), func(r *route.Router) {
					handler.RegisterProvider(r, typ)
					handler.RegisterProviderWrites(r, typ)
					registerUnported(r, secretScanningProviderRoutes(typ.DisplayName()), "Secret Scanning "+typ.DisplayName()+" Data Sources")
				})
			}
		},
	})
}

func (p secretScanningPermission) AssertDataSources(ctx context.Context, actor *auth.Identity, projectID string, action datasourceservice.Action) error {
	return p.assert(ctx, actor, projectID, string(action), project.SubSecretScanningDataSources)
}

// dataSourceLockTTL matches the TS DATA_SOURCE_LOCK_TTL_MS.
const dataSourceLockTTL = time.Minute

type secretScanningDataSourceLocks struct {
	keyStore keystore.KeyStore
	logger   *slog.Logger
}

func (l secretScanningDataSourceLocks) LockDataSource(ctx context.Context, id uuid.UUID) (func(context.Context), error) {
	lock, err := l.keyStore.AcquireLock(ctx, []string{keystore.PrefixSecretScanningDataSourceLock(id.String())}, dataSourceLockTTL, nil)
	if err != nil {
		return nil, err
	}
	return func(ctx context.Context) {
		// A slow provider can outlive the TTL, and releasing an expired lock fails.
		if err := lock.Release(ctx); err != nil {
			l.logger.WarnContext(ctx, "secretScanningV2Service: Failed to release data source lock", "dataSourceId", id, "error", err)
		}
	}, nil
}

// secretScanningAlerts resolves the alerting service on first use, since Resolve is unavailable during Build.
type secretScanningAlerts struct{ w *Wiring }

func (a secretScanningAlerts) DeleteForDataSource(ctx context.Context, tx *pgtx.Tx, id uuid.UUID) error {
	alerts := Resolve[*alertservice.Service](a.w, AlertingServiceName)
	_, err := alerts.DeleteForResources(ctx, tx, alertstore.Selector{ResourceType: datasourcemodels.AlertResourceType, ResourceIDs: []string{id.String()}})
	return err
}
