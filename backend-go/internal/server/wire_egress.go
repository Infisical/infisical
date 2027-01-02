package server

import (
	"context"
	"net"
	"net/url"

	"github.com/infisical/api/internal/platform/breachedpassword"
	"github.com/infisical/api/internal/platform/config"
	"github.com/infisical/api/internal/platform/egress"
	"github.com/infisical/api/internal/platform/httpclient"
)

// Names of the outbound services every domain shares. Resolve them from Mount or later:
//
//	Resolve[*httpclient.Client](w, OutboundClient)        requests to URLs Infisical chooses
//	Resolve[*breachedpassword.Checker](w, BreachedPasswordChecker)
const (
	OutboundClient          = "platform/httpclient"
	BreachedPasswordChecker = "platform/breachedpassword"
)

// URLEgressPolicy is the policy for a feature that calls URLs a user configured (webhooks, OIDC
// discovery, log streams). featureAllowsInternal is the feature's own *_ALLOW_INTERNAL_IP setting,
// false when it has none. Development mode allows everything, as the TypeScript backend does.
func URLEgressPolicy(cfg *config.Config, featureAllowsInternal bool) egress.Policy {
	return egress.Policy{
		AllowInternal: cfg.IsDevelopmentMode || cfg.AllowInternalIPConnections || featureAllowsInternal,
	}
}

// HostEgressPolicy is the policy for a feature that connects to a host a user configured outside
// HTTP (a database for dynamic secrets or rotation, an LDAP server). On top of URLEgressPolicy it
// refuses Infisical's own database, Redis and ClickHouse hosts. Development and test mode check
// nothing, as the TypeScript backend does.
func HostEgressPolicy(cfg *config.Config, featureAllowsInternal bool) egress.Policy {
	if cfg.IsDevelopmentMode || cfg.IsTestMode {
		return egress.Policy{AllowInternal: true}
	}
	return egress.Policy{
		AllowInternal: cfg.AllowInternalIPConnections || featureAllowsInternal,
		Reserved:      egress.NewReservedHosts(infisicalServiceHosts(cfg), net.DefaultResolver),
	}
}

// GatewayEgressPolicy is the policy for dialing a gateway's own listen address. A direct gateway
// lives on a private network, so private space is allowed; loopback, link-local (cloud metadata)
// and Infisical's own services are not.
func GatewayEgressPolicy(cfg *config.Config) egress.Policy {
	if cfg.IsDevelopmentMode || cfg.IsTestMode {
		return egress.Policy{AllowInternal: true}
	}
	return egress.Policy{
		AllowPrivate: true,
		Reserved:     egress.NewReservedHosts(infisicalServiceHosts(cfg), net.DefaultResolver),
	}
}

func infisicalServiceHosts(cfg *config.Config) []string {
	dbHost := cfg.DBHost
	if dbHost == "" {
		dbHost = hostOfURL(cfg.DBConnectionURI)
	}
	hosts := []string{dbHost}
	for _, replica := range cfg.DBReadReplicas {
		hosts = append(hosts, hostOfURL(replica.DBConnectionURI))
	}
	return append(hosts, hostOfURL(cfg.RedisURL), hostOfURL(cfg.ClickhouseURL), hostOfURL(cfg.AuditLogsDBConnectionURI))
}

func hostOfURL(raw string) string {
	parsed, err := url.Parse(raw)
	if err != nil {
		return ""
	}
	return parsed.Hostname()
}

func init() {
	RegisterDomain(Domain{
		Name: "platform/outboundhttp",
		Build: func(_ context.Context, w *Wiring) error {
			cfg := w.Infra.Config
			// Only first-party and vendor endpoints are called with this client, so no feature
			// setting widens its policy.
			client := httpclient.New(w.Logger, URLEgressPolicy(cfg, false))

			Provide(w, OutboundClient, client)
			Provide(w, BreachedPasswordChecker, breachedpassword.NewChecker(w.Logger, client, breachedpassword.Enabled(cfg)))
			return nil
		},
	})
}
