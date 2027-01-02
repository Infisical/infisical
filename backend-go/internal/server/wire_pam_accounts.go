package server

import (
	"context"

	accounthandler "github.com/infisical/api/internal/domain/pam/account/handler"
	accountservice "github.com/infisical/api/internal/domain/pam/account/service"
	accountstore "github.com/infisical/api/internal/domain/pam/account/store"
	kmsservice "github.com/infisical/api/internal/domain/platform/kmscore/service"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *accounthandler.Handler
	RegisterDomain(Domain{
		Name: "pam/account",
		Build: func(ctx context.Context, w *Wiring) error {
			db := w.Infra.DB
			svc := accountservice.New(ctx, w.Logger, &accountservice.Deps{
				Store: accountstore.NewPostgres(pgtx.PoolConn(db)),
				Tx: pgtx.NewRunner(db, func(c pgtx.Conn) accountservice.Stores {
					return accountservice.Stores{Accounts: accountstore.NewPostgres(c)}
				}),
				Projects:    pamAccountProjects{db: db},
				Permissions: pamAccountPermissions{db: db},
				Membership:  pamAccountMembership{permission: w.Services.Platform.Permission},
				Secrets:     pamAccountSecrets{w: w},
			})
			handler = accounthandler.New(svc, w.Services.Platform.AuditLog)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/pam/accounts", handler.Register)
			w.Router.Route("/api/v1/pam/device-verifications", accounthandler.RegisterDeviceVerification)
		},
	})
}

type pamAccountSecrets struct{ w *Wiring }

func (s pamAccountSecrets) Encrypt(ctx context.Context, projectID string, plain []byte) ([]byte, error) {
	cipher, err := Resolve[*kmsservice.DataKeys](s.w, KmsCoreDataKeys).ProjectCipher(ctx, projectID)
	if err != nil {
		return nil, err
	}
	return cipher.Encrypt(plain)
}

func (s pamAccountSecrets) Decrypt(ctx context.Context, projectID string, blob []byte) ([]byte, error) {
	cipher, err := Resolve[*kmsservice.DataKeys](s.w, KmsCoreDataKeys).ProjectCipher(ctx, projectID)
	if err != nil {
		return nil, err
	}
	return cipher.Decrypt(blob)
}
