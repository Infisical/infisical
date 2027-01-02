package server

import (
	"context"
	"time"

	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	usagereporthandler "github.com/infisical/api/internal/domain/platform/usagereport/handler"
	usagereportservice "github.com/infisical/api/internal/domain/platform/usagereport/service"
	usagereportstore "github.com/infisical/api/internal/domain/platform/usagereport/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *usagereporthandler.Handler
	RegisterDomain(Domain{
		Name: "platform/usagereport",
		Build: func(ctx context.Context, w *Wiring) error {
			svc := usagereportservice.New(ctx, w.Logger, &usagereportservice.Deps{
				Store:   usagereportstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				License: usageReportLicense{w},
				Now:     time.Now,
			})
			handler = usagereporthandler.New(svc)
			return nil
		},
		Mount: func(w *Wiring) { w.Router.Route("/api/v1/admin", handler.Register) },
	})
}

// License is built by its own wire file in an undefined order, so it is resolved per request.
type usageReportLicense struct{ w *Wiring }

func (l usageReportLicense) license() *licenseservice.Service {
	return Resolve[*licenseservice.Service](l.w, licenseServiceName)
}

func (l usageReportLicense) HasOfflineLicenseKey() bool { return l.license().HasOfflineLicenseKey() }
func (l usageReportLicense) LicenseID() string          { return l.license().InstanceEntitlements().LicenseID() }
