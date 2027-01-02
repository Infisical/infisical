package server

import (
	"context"

	accesscontrolservice "github.com/infisical/api/internal/domain/platform/accesscontrol/service"
	accesscontrolstore "github.com/infisical/api/internal/domain/platform/accesscontrol/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// ActorGrantsServiceName is the name scope owners Resolve the actor-grants service under.
const ActorGrantsServiceName = "platform/accesscontrol/actor-grants"

// RolesServiceName is the name scope owners Resolve the custom-role service under.
const RolesServiceName = "platform/accesscontrol/roles"

// PrivilegesServiceName is the name scope owners Resolve the additional-privilege service under.
const PrivilegesServiceName = "platform/accesscontrol/privileges"

func init() {
	RegisterDomain(Domain{
		Name: "platform/accesscontrol",
		Build: func(_ context.Context, w *Wiring) error {
			Provide(w, ActorGrantsServiceName, accesscontrolservice.NewActorGrants(w.Logger, accesscontrolservice.ActorGrantsDeps{
				Grants:                   accesscontrolstore.NewGrantsPostgres(pgtx.PoolConn(w.Infra.DB)),
				Cache:                    w.Infra.KeyStore,
				FingerprintCheckInterval: accesscontrolservice.DefaultFingerprintCheckInterval,
			}))
			Provide(w, RolesServiceName, accesscontrolservice.NewRoles(accesscontrolstore.NewRolesPostgres(pgtx.PoolConn(w.Infra.DB))))
			// TODO(port): approvals — pass its DeletedGrantCloser; until then deleting a privilege an approval
			// grant created is refused.
			Provide(w, PrivilegesServiceName, accesscontrolservice.NewPrivileges(accesscontrolservice.PrivilegesDeps{
				Privileges: accesscontrolstore.NewPrivilegesPostgres(pgtx.PoolConn(w.Infra.DB)),
				Runner: pgtx.NewRunner(w.Infra.DB, func(conn pgtx.Conn) accesscontrolservice.PrivilegeStores {
					return accesscontrolservice.PrivilegeStores{Privileges: accesscontrolstore.NewPrivilegesPostgres(conn)}
				}),
				DeletedGrants: nil,
			}))
			return nil
		},
	})
}
