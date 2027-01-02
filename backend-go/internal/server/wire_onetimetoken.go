package server

import (
	"context"
	"time"

	onetimetokenservice "github.com/infisical/api/internal/domain/platform/onetimetoken/service"
	onetimetokenstore "github.com/infisical/api/internal/domain/platform/onetimetoken/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const OneTimeTokenServiceName = "platform/onetimetoken"

// KeyStoreTtls.EmailSignupOtpInSeconds in the TS backend.
const emailSignupOTPLifetime = 5 * time.Minute

func init() {
	RegisterDomain(Domain{
		Name: OneTimeTokenServiceName,
		Build: func(_ context.Context, w *Wiring) error {
			cfg := w.Infra.Config
			Provide(w, OneTimeTokenServiceName, onetimetokenservice.New(&onetimetokenservice.Deps{
				Store: onetimetokenstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Tx: pgtx.NewRunner(w.Infra.DB, func(conn pgtx.Conn) onetimetokenservice.Stores {
					return onetimetokenservice.Stores{Tokens: onetimetokenstore.NewPostgres(conn)}
				}),
				SignupOTPs: onetimetokenstore.NewSignupOTPCache(w.Infra.KeyStore),
				Config: onetimetokenservice.Config{
					AuthSecret: cfg.AuthSecret, SaltRounds: cfg.SaltRounds, SignupOTPLifetime: emailSignupOTPLifetime,
				},
			}))
			return nil
		},
	})
}
