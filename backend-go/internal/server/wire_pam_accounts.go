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
			svc := accountservice.New(ctx, w.Logger, &accountservice.Deps{
				Store:       accountstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Projects:    pamAccountProjects{db: w.Infra.DB},
				Permissions: pamAccountPermissions{db: w.Infra.DB},
				Secrets:     pamAccountSecrets{w: w},
			})
			handler = accounthandler.New(svc)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/pam/accounts", handler.Register)
		},
	})
}

type pamAccountSecrets struct{ w *Wiring }

func (s pamAccountSecrets) Decrypt(ctx context.Context, projectID string, blob []byte) ([]byte, error) {
	cipher, err := Resolve[*kmsservice.DataKeys](s.w, KmsCoreDataKeys).ProjectCipher(ctx, projectID)
	if err != nil {
		return nil, err
	}
	return cipher.Decrypt(blob)
}
