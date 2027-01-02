package server

import (
	"context"

	"github.com/google/uuid"

	accountservice "github.com/infisical/api/internal/domain/pam/account/service"
	accountstore "github.com/infisical/api/internal/domain/pam/account/store"

	deviceposturehandler "github.com/infisical/api/internal/domain/pam/deviceposture/handler"
	devicepostureservice "github.com/infisical/api/internal/domain/pam/deviceposture/service"
	deviceposturestore "github.com/infisical/api/internal/domain/pam/deviceposture/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *deviceposturehandler.Handler
	RegisterDomain(Domain{
		Name: "pam/deviceposture",
		Build: func(ctx context.Context, w *Wiring) error {
			db := w.Infra.DB
			svc := devicepostureservice.New(ctx, w.Logger, &devicepostureservice.Deps{
				Store:       deviceposturestore.NewPostgres(pgtx.PoolConn(db)),
				Projects:    pamAccountProjects{db: db},
				Accounts:    pamDevicePostureAccounts{store: accountstore.NewPostgres(pgtx.PoolConn(db))},
				Membership:  pamAccountMembership{permission: w.Services.Platform.Permission},
				Permissions: pamDevicePosturePermissions{permissions: pamAccountPermissions{db: db}},
			})
			handler = deviceposturehandler.New(svc)
			return nil
		},
		Mount: func(w *Wiring) { w.Router.Route("/api/v1/pam/device-verifications", handler.Register) },
	})
}

type pamDevicePostureAccounts struct{ store *accountstore.Postgres }

func (a pamDevicePostureAccounts) FindAccount(ctx context.Context, id uuid.UUID) (*devicepostureservice.Account, error) {
	d, err := a.store.FindDetail(ctx, id)
	if err != nil || d == nil {
		return nil, err
	}
	return &devicepostureservice.Account{ProjectID: d.Account.ProjectID(), FolderID: d.Account.FolderID()}, nil
}

type pamDevicePosturePermissions struct{ permissions pamAccountPermissions }

func (p pamDevicePosturePermissions) AssertAccountAccess(ctx context.Context, actor *auth.Identity, projectID string, accountID uuid.UUID, folderID *uuid.UUID, action string) error {
	return p.permissions.AssertAccountAccess(ctx, actor, projectID, accountID, folderID, accountservice.Action(action))
}
