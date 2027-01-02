package server

import (
	"context"
	"net"

	"github.com/infisical/api/internal/platform/breachedpassword"
	"github.com/infisical/api/internal/platform/httpclient"
	"github.com/infisical/api/internal/platform/safehttp"
)

// Names of the outbound HTTP services every domain shares. Resolve them from Mount or later:
//
//	Resolve[*safehttp.Guard](w, OutboundGuard)            host and URL checks for user-supplied targets
//	Resolve[*safehttp.Client](w, OutboundSafeClient)      requests to user-supplied URLs
//	Resolve[*httpclient.Client](w, OutboundClient)        requests to URLs Infisical chooses
//	Resolve[*breachedpassword.Checker](w, BreachedPasswordChecker)
const (
	OutboundGuard           = "platform/safehttp/guard"
	OutboundSafeClient      = "platform/safehttp/client"
	OutboundClient          = "platform/httpclient"
	BreachedPasswordChecker = "platform/breachedpassword"
)

func init() {
	RegisterDomain(Domain{
		Name: "platform/outboundhttp",
		Build: func(_ context.Context, w *Wiring) error {
			cfg := w.Infra.Config
			guard := safehttp.NewGuard(w.Logger, safehttp.SettingsFromConfig(cfg), net.DefaultResolver)
			client := httpclient.New(w.Logger)

			Provide(w, OutboundGuard, guard)
			Provide(w, OutboundSafeClient, safehttp.NewClient(w.Logger, guard))
			Provide(w, OutboundClient, client)
			Provide(w, BreachedPasswordChecker, breachedpassword.NewChecker(w.Logger, client, breachedpassword.Enabled(cfg)))
			return nil
		},
	})
}
