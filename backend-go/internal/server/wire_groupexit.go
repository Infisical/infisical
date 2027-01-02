package server

import (
	"context"

	additionalprivilegestore "github.com/infisical/api/internal/domain/platform/additionalprivilege/store"
	eventservice "github.com/infisical/api/internal/domain/platform/events/service"
	groupexitservice "github.com/infisical/api/internal/domain/platform/groupexit/service"
	groupexitstore "github.com/infisical/api/internal/domain/platform/groupexit/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var svc *groupexitservice.Service
	RegisterDomain(Domain{
		Name: "platform/groupexit",
		Build: func(ctx context.Context, w *Wiring) error {
			svc = groupexitservice.New(ctx, w.Logger, &groupexitservice.Deps{
				Store:  groupexitstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Tx:     pgtx.NewRunner(w.Infra.DB, groupexitstore.NewPostgres),
				Grants: additionalprivilegestore.NewApprovalGrants(w.Infra.DB),
			})
			return nil
		},
		// Consumers must be registered before the events module starts.
		Mount: func(w *Wiring) {
			events := Resolve[*eventservice.Service](w, ProvidedEvents)
			for _, consumer := range svc.Consumers() {
				if err := events.RegisterConsumer(consumer); err != nil {
					panic(err)
				}
			}
		},
	})
}
