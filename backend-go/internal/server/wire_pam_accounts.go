package server

import (
	"context"

	"github.com/google/uuid"

	accounthandler "github.com/infisical/api/internal/domain/pam/account/handler"
	accountservice "github.com/infisical/api/internal/domain/pam/account/service"
	accountstore "github.com/infisical/api/internal/domain/pam/account/store"
	kmsservice "github.com/infisical/api/internal/domain/platform/kmscore/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *accounthandler.Handler
	RegisterDomain(Domain{
		Name: "pam/account",
		Build: func(ctx context.Context, w *Wiring) error {
			svc := accountservice.New(ctx, w.Logger, &accountservice.Deps{
				Store:       accountstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Projects:    pamProjects{db: w.Infra.DB},
				Permissions: pamAccountPermissions{},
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

// pamAccountPermissions is the PAM resource permission check.
// TODO(port): pam-core owns the PAM permission service (assertAccountAccess); until it is on the base branch
// no account access can be granted, so every check refuses with 501 rather than guessing.
type pamAccountPermissions struct{}

func (pamAccountPermissions) AssertAccountAccess(context.Context, *auth.Identity, string, uuid.UUID, *uuid.UUID, accountservice.Action) error {
	return errutil.NotImplemented("PAM account permissions are not supported in this version")
}

type pamAccountSecrets struct{ w *Wiring }

func (s pamAccountSecrets) Decrypt(ctx context.Context, projectID string, blob []byte) ([]byte, error) {
	cipher, err := Resolve[*kmsservice.DataKeys](s.w, KmsCoreDataKeys).ProjectCipher(ctx, projectID)
	if err != nil {
		return nil, err
	}
	return cipher.Decrypt(blob)
}
