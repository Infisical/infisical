// Package infisical runs the application under test.
//
// This is the one module that knows what Infisical is. Everything it needs from the
// product is a Docker image, a set of environment variables, and the OpenAPI spec,
// which is the whole contract that lets the suite survive a reimplementation.
package infisical

import (
	"context"
	"fmt"

	"github.com/Infisical/infisical/tests/fakes/github"
	"github.com/Infisical/infisical/tests/fakes/license"
	"github.com/Infisical/infisical/tests/fakes/oauth"
	"github.com/Infisical/infisical/tests/fakes/slack"
	"github.com/Infisical/infisical/tests/fakes/smtp"
	"github.com/Infisical/infisical/tests/infra"
	"github.com/Infisical/infisical/tests/infra/clickhouse"
	"github.com/Infisical/infisical/tests/infra/fakenet"
	"github.com/Infisical/infisical/tests/infra/postgres"
	"github.com/Infisical/infisical/tests/infra/redis"
)

const (
	Key = infra.ModuleKey("infisical")

	// backend/Dockerfile: ENV HOST=0.0.0.0, EXPOSE 4000. The standalone image uses
	// 8080; this is not that image.
	port = 4000

	// Fixed, never generated per process.
	//
	// A container is adopted by name, so a second test binary inherits whatever the
	// first one started. If these varied, that binary would mint tokens under a
	// different AUTH_SECRET than the running server validates with, and every
	// request would fail authentication for no visible reason.
	//
	// 32 hex characters, which is the non-FIPS form. The base64 value in
	// docker-compose.test.yml is the FIPS root-key variant and is not interchangeable.
	authSecret    = "4bnfe4e407b8921c104518903515b218"
	encryptionKey = "6c1fe4e407b8911c104518103505b218"
)

// OAuthClients are the OAuth app credentials the instance boots with, one pair per
// login provider. A provider fake checks a token request against these.
var OAuthClients = map[string]string{
	"CLIENT_ID_GOOGLE_LOGIN":     oauth.GoogleClientID,
	"CLIENT_SECRET_GOOGLE_LOGIN": oauth.GoogleClientSecret,
	"CLIENT_ID_GITHUB_LOGIN":     oauth.GitHubClientID,
	"CLIENT_SECRET_GITHUB_LOGIN": oauth.GitHubClientSecret,
	"CLIENT_ID_GITLAB_LOGIN":     oauth.GitLabClientID,
	"CLIENT_SECRET_GITLAB_LOGIN": oauth.GitLabClientSecret,
}

type module struct {
	image      Image
	env        map[string]string
	files      []infra.File
	runModes   string
	clickhouse bool
}

type Option func(*module)

// WithImage pins the image instead of resolving one.
func WithImage(img Image) Option { return func(m *module) { m.image = img } }

// WithEnv overrides or adds an environment variable.
func WithEnv(k, v string) Option { return func(m *module) { m.env[k] = v } }

func WithFile(src, dst string) Option {
	return func(m *module) { m.files = append(m.files, infra.File{Src: src, Dst: dst}) }
}

// WithRunModes sets INFISICAL_RUN_MODES. A pod that does not include "api" serves
// /api/status and no product routes, which is a thing worth asserting.
func WithRunModes(modes string) Option { return func(m *module) { m.runModes = modes } }

// WithClickHouse stores audit logs in the stack's ClickHouse instead of Postgres. Declare the clickhouse module
// beside it (harness.WithClickHouse does both).
func WithClickHouse() Option { return func(m *module) { m.clickhouse = true } }

func Module(opts ...Option) infra.Module {
	m := &module{env: map[string]string{}}
	for _, o := range opts {
		o(m)
	}
	return m
}

func (m *module) Key() infra.ModuleKey { return Key }

// Requires is the hard floor. env.ts enforces Redis with a zod refine, and the
// database URI has a default that resolves to a literal "undefined" host, so both
// fail at connect time rather than parse time if absent. fakenet is what makes
// outbound calls, mail and entitlements controllable, and mail is what makes creating
// a user possible at all.
func (m *module) Requires() []infra.ModuleKey {
	keys := []infra.ModuleKey{postgres.Key, redis.Key, fakenet.Key}
	if m.clickhouse {
		keys = append(keys, clickhouse.Key)
	}
	return keys
}

func (m *module) Name() infra.NameParts {
	return infra.NameParts{Module: "infisical", Fingerprint: m.image.ShortID()}
}

func (m *module) Start(ctx context.Context, d infra.Deps) (infra.Handle, error) {
	if m.image.Ref == "" {
		return nil, fmt.Errorf("infisical: no image; pass WithImage(ResolveImage(...))")
	}

	self := d.ContainerName()
	env := map[string]string{
		"DB_CONNECTION_URI": postgres.MustFrom(d).DSN(infra.Internal),
		"REDIS_URL":         redis.MustFrom(d).URL(infra.Internal),
		"AUTH_SECRET":       authSecret,
		"ENCRYPTION_KEY":    encryptionKey,
		"PORT":              fmt.Sprint(port),
		"NODE_ENV":          "production",
		"TELEMETRY_ENABLED": "false",
		// Serve every route and every field at /api/docs/json. The suite generates
		// every call it makes and has no hand-written client to fall back on, so a
		// route missing from the spec is a route no test can reach.
		"OPENAPI_FULL_SPEC": "true",
		// https although the server listens on plain http: nothing dials SITE_URL, and a
		// delegated approval system refuses a callback URL that is not https.
		"SITE_URL": fmt.Sprintf("https://%s:%d", self, port),
		// The backend signs with ML-DSA, the post-quantum algorithm KMS keys offer, by running
		// an `openssl` binary: PQC_OPENSSL_BIN_PATH, else /opt/openssl-pqc/bin/openssl. The
		// release images (Dockerfile.standalone-infisical, the FIPS image) build an OpenSSL
		// 3.5 into that path; backend/Dockerfile, which the harness builds, does not, so every
		// ML-DSA call would fail with a 500. The image's own Debian OpenSSL is also 3.5 and
		// supports ML-DSA, so the suites run the same backend code against that build instead
		// of the release's.
		"PQC_OPENSSL_BIN_PATH": "/usr/bin/openssl",
		// bcrypt cost for passwords, email and invite codes, and client secrets. Every
		// tenant and user the harness creates pays several hashes and compares, and at
		// the default cost they saturate the server's CPU and the libuv pool its other
		// crypto shares. 4 is bcrypt's minimum; nothing a test asserts depends on it.
		"SALT_ROUNDS": "4",
		// At info the instance logs several lines per request, mostly plan lookups. Under
		// a full run that was hundreds of lines a second, serialized by the server and
		// again by Docker's log driver, for nothing a failing test reads. Warnings and
		// errors still reach the container log.
		"PINO_LOG_LEVEL": "warn",
		// Where an RFC 9440 proxy such as Cloudflare puts a client certificate's intermediates.
		"IDENTITY_TLS_CERT_AUTH_CLIENT_CERTIFICATE_CHAIN_HEADER_KEY": "x-identity-tls-cert-auth-client-cert-chain",
		// Infrastructure Management is internal and off by default; the iac suite creates its projects.
		"INTERNAL_INFRA_MANAGEMENT_ENABLED": "true",
	}
	if m.runModes != "" {
		env["INFISICAL_RUN_MODES"] = m.runModes
	}
	if m.clickhouse {
		env["CLICKHOUSE_URL"] = clickhouse.MustFrom(d).URL(infra.Internal)
	}

	// Outbound interception is DNS, not a proxy. Every hostname resolves to fakenet,
	// which answers as the service or refuses by name, so no HTTP client has to
	// honour HTTP_PROXY. Docker's embedded resolver still answers container names
	// first, so Postgres and Redis are unaffected.
	fn := fakenet.MustFrom(d)
	if err := fn.VerifyCA(ctx); err != nil {
		return nil, err
	}
	env["NODE_EXTRA_CA_CERTS"] = fakenet.CAPath

	// fakenet answers for public hostnames from a private address, which the SSRF
	// guard would otherwise refuse. Node also warns about a missing
	// NODE_EXTRA_CA_CERTS and carries on, so the mounted CA is not optional: without
	// it HTTP keeps working and every real provider breaks.
	env["ALLOW_INTERNAL_IP_CONNECTIONS"] = "true"
	// Audit log streams run their own SSRF check with a separate switch.
	env["AUDIT_LOG_STREAM_ALLOW_INTERNAL_IP"] = "true"

	// OAuth login strategies are registered only at boot, so a test cannot turn one on
	// later. The fakes answer for the real hosts; these only have to be non-empty.
	for k, v := range OAuthClients {
		env[k] = v
	}

	// The Slack app of the Slack workflow integration. The instance falls back to these
	// when it has stored no Slack credentials; the slack fake checks oauth.v2.access
	// against the same pair.
	env["WORKFLOW_SLACK_CLIENT_ID"] = slack.ClientID
	env["WORKFLOW_SLACK_CLIENT_SECRET"] = slack.ClientSecret

	// The IaC GitHub App the instance acts as. The github fake checks the app's JWTs against this
	// key, and the oauth fake redeems install callbacks for the same client as GitHub login.
	env["INF_APP_CONNECTION_GITHUB_IAC_APP_CLIENT_ID"] = oauth.GitHubClientID
	env["INF_APP_CONNECTION_GITHUB_IAC_APP_CLIENT_SECRET"] = oauth.GitHubClientSecret
	env["INF_APP_CONNECTION_GITHUB_IAC_APP_SLUG"] = github.IacAppSlug
	env["INF_APP_CONNECTION_GITHUB_IAC_APP_ID"] = github.IacAppID
	env["INF_APP_CONNECTION_GITHUB_IAC_APP_PRIVATE_KEY"] = github.IacAppPrivateKeyPEM
	env["INF_APP_CONNECTION_GITHUB_IAC_APP_WEBHOOK_SECRET"] = github.IacAppWebhookSecret

	// The Radar GitHub App, which secret scanning acts as.
	env["INF_APP_CONNECTION_GITHUB_RADAR_APP_CLIENT_ID"] = oauth.GitHubClientID
	env["INF_APP_CONNECTION_GITHUB_RADAR_APP_CLIENT_SECRET"] = oauth.GitHubClientSecret
	env["INF_APP_CONNECTION_GITHUB_RADAR_APP_SLUG"] = github.RadarAppSlug
	env["INF_APP_CONNECTION_GITHUB_RADAR_APP_ID"] = github.RadarAppID
	env["INF_APP_CONNECTION_GITHUB_RADAR_APP_PRIVATE_KEY"] = github.RadarAppPrivateKeyPEM
	env["INF_APP_CONNECTION_GITHUB_RADAR_APP_WEBHOOK_SECRET"] = github.RadarAppWebhookSecret

	// The service account the instance impersonates GCP App Connections' accounts with,
	// for the GCP Certificate Manager sync. Instance-wide, so it also enables GCP dynamic
	// secrets and PAM GCP for every shared suite. The oauth fake verifies its signature.
	env["INF_APP_CONNECTION_GCP_SERVICE_ACCOUNT_CREDENTIAL"] = oauth.GCPInstanceCredential()

	// The License Server is one more fake, reached the same way as any other third
	// party: by name, over TLS fakenet terminates. It is what makes entitlements
	// resolve per organization rather than per instance.
	for k, v := range license.Env() {
		env[k] = v
	}

	env["SMTP_HOST"] = fakenet.IP
	env["SMTP_PORT"] = fmt.Sprint(smtp.Port)
	env["SMTP_FROM_ADDRESS"] = "harness@infisical.test"
	env["SMTP_FROM_NAME"] = "Infisical Harness"
	// Defaults to true in env.ts, and the fake offers no STARTTLS, so leaving it on
	// makes every send fail.
	env["SMTP_REQUIRE_TLS"] = "false"

	for k, v := range m.env {
		env[k] = v
	}

	c, err := d.Run(ctx, infra.ContainerSpec{
		Image: m.image.Ref,
		Env:   env,
		Ports: []int{port},
		Files: append([]infra.File{{Src: fn.CAPEMFile(), Dst: fakenet.CAPath}}, m.files...),
		DNS:   []string{fn.Resolver()},
		// /api/status is registered before the run-mode guard, so it answers even on
		// a pod that serves no product routes. It also reports emailConfigured and
		// redisConfigured, which the harness asserts so a misconfigured SMTP is a
		// boot failure rather than a mysterious timeout twenty tests later.
		Ready: readyStrategy(),
		Check: checkStatus,
	})
	if err != nil {
		return nil, err
	}
	return &Handle{c: c, image: m.image}, nil
}

// Handle is a running Infisical.
type Handle struct {
	c     infra.Container
	image Image
}

func (h *Handle) Endpoint(m infra.Mode) infra.Endpoint { return h.c.Endpoint(m, port) }
func (h *Handle) Stop(ctx context.Context) error       { return h.c.Stop(ctx) }
func (h *Handle) Image() Image                         { return h.image }

// BaseURL is the API root. Almost always External: the Go test process calls it.
func (h *Handle) BaseURL(m infra.Mode) string { return h.Endpoint(m).URL("http") }

// SiteURL is the SITE_URL the server was started with: the SAML audience, and the
// origin of every redirect it builds. Not reachable from the test process.
func (h *Handle) SiteURL() string { return h.Endpoint(infra.Internal).URL("https") }

// Logs is what a failure dumps. Under a Shared profile one instance serves every
// parallel tenant, so a caller filters by org id rather than printing all of it.
func (h *Handle) Logs(ctx context.Context) (string, error) { return h.c.Logs(ctx) }

func From(d infra.Deps) (*Handle, bool) { return d.Get[*Handle](Key) }

// Status is the part of GET /api/status the harness cares about.
type Status struct {
	EmailConfigured bool
	RedisConfigured bool
	SignupAllowed   bool
}

// Status reads GET /api/status, for instance-wide configuration no other response
// exposes.
func (h *Handle) Status(ctx context.Context) (Status, error) {
	c, err := NewClient(h.BaseURL(infra.External))
	if err != nil {
		return Status{}, err
	}
	res, err := c.GetInstanceStatusWithResponse(ctx)
	if err != nil {
		return Status{}, fmt.Errorf("infisical: reading status: %w", err)
	}
	if res.JSON200 == nil {
		return Status{}, apiError("status", res.StatusCode(), res.Body)
	}
	return Status{
		EmailConfigured: deref(res.JSON200.EmailConfigured),
		RedisConfigured: deref(res.JSON200.RedisConfigured),
		SignupAllowed:   deref(res.JSON200.InviteOnlySignup),
	}, nil
}

func deref(b *bool) bool { return b != nil && *b }
