// Package harness runs Infisical for a test suite.
//
// A test package declares a profile and nothing else:
//
//	func TestMain(m *testing.M) { harness.Main(m, harness.Shared) }
//
// Everything below that line -- container lifetimes, adopt-or-create, the network,
// bootstrap, entitlements -- is implementation a test never names.
package harness

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"

	"github.com/Infisical/infisical/tests/fakes/azure"
	"github.com/Infisical/infisical/tests/fakes/license"
	"github.com/Infisical/infisical/tests/fakes/oauth"
	"github.com/Infisical/infisical/tests/harness/infisical"
	"github.com/Infisical/infisical/tests/infra"
	"github.com/Infisical/infisical/tests/infra/clickhouse"
	"github.com/Infisical/infisical/tests/infra/fakenet"
	"github.com/Infisical/infisical/tests/internal/id"
)

// current is the stack Main built, read by From. One per test binary, which is what
// a package-level variable is for.
var current *Stack

// Stack is a running Infisical and everything around it.
type Stack struct {
	profile  Profile
	modules  map[infra.ModuleKey]infra.Handle
	log      infra.Logger
	pkg      string
	mainFile string

	app  *infisical.Handle
	root infisical.Root

	// defaultPlan is what a tenant gets unless it asks for something narrower. Nil
	// leaves the license fake's own default, Enterprise.
	defaultPlan *license.Plan

	adminOnce     sync.Once
	instanceAdmin *Principal
}

// Option adjusts what Main brings up.
type Option func(*config)

type config struct {
	extra      []infra.Module
	plan       *license.Plan
	env        map[string]string
	files      []infra.File
	clickhouse bool
}

// WithInfra adds a container the harness does not know about, for a suite that needs
// one: Pebble for ACME, a target database for rotation.
func WithInfra(mods ...infra.Module) Option {
	return func(c *config) { c.extra = append(c.extra, mods...) }
}

// WithInfisicalEnv sets an environment variable on the package's own Infisical, such as
// RELAY_AUTH_SECRET. Isolated only: a shared instance is adopted by name and keeps the
// environment it was created with, so a Shared package asking for one would silently
// not get it.
func WithInfisicalEnv(key, value string) Option {
	return func(c *config) {
		if c.env == nil {
			c.env = map[string]string{}
		}
		c.env[key] = value
	}
}

// WithInfisicalFile swaps a file into the package's Infisical before boot. Isolated
// only, same reason as WithInfisicalEnv.
func WithInfisicalFile(src, dst string) Option {
	return func(c *config) { c.files = append(c.files, infra.File{Src: src, Dst: dst}) }
}

// WithClickHouse runs a ClickHouse and has the package's Infisical store audit logs there instead of Postgres.
// Isolated only, same reason as WithInfisicalEnv.
func WithClickHouse() Option {
	return func(c *config) {
		c.extra = append(c.extra, clickhouse.Module())
		c.clickhouse = true
	}
}

// WithDefaultPlan sets the entitlements a tenant gets unless it asks for others.
func WithDefaultPlan(p license.Plan) Option {
	return func(c *config) { c.plan = &p }
}

// checkInstanceOptions refuses options that change the instance's environment on a Shared profile: a shared instance
// is adopted by name and keeps the environment it was created with, so the option would silently not apply, or apply
// to every other shared suite.
func checkInstanceOptions(profile Profile, cfg *config) error {
	if (len(cfg.env) > 0 || len(cfg.files) > 0 || cfg.clickhouse) && profile != Isolated {
		return fmt.Errorf("harness: WithInfisicalEnv, WithInfisicalFile and WithClickHouse need harness.Isolated; a shared instance keeps the environment it was created with")
	}
	return nil
}

// Main brings the stack up, runs the package's tests, and tears down what it owns.
//
// It calls os.Exit, so it never returns.
func Main(m *testing.M, profile Profile, opts ...Option) {
	cfg := &config{}
	for _, o := range opts {
		o(cfg)
	}

	_, file, _, _ := runtime.Caller(1)
	code, err := run(m, profile, cfg, file)
	if err != nil {
		fmt.Fprintf(os.Stderr, "harness: %v\n", err)
		os.Exit(1)
	}
	os.Exit(code)
}

func run(m *testing.M, profile Profile, cfg *config, mainFile string) (int, error) {
	ctx := context.Background()

	stack, owned, err := bringUp(ctx, profile, cfg, packageNameFor(mainFile))
	if err != nil {
		return 0, err
	}
	defer stopAll(ctx, owned)

	// Opened before any test runs, so nothing a test triggers can happen before it is
	// listening. Azure and GCP are scoped by ids derived from the credential (a client
	// UUID, a service account email), which cannot carry the binary's prefix.
	if fn, ok := stack.modules[fakenet.Key].(*fakenet.Handle); ok {
		wholeHosts := append([]string{license.Host, azure.KeyVault.Host(), azure.DNS.Host(), azure.BotConnector.Host(), oauth.GCPCertificateManager.Host(), oauth.GCPCloudDNS.Host()}, oauth.GCPServiceAccountHosts()...)
		if err := fakenet.Listen(ctx, fn.AdminURL(), id.Binary(), wholeHosts...); err != nil {
			return 0, err
		}
	}

	stack.mainFile = mainFile
	current = stack
	return m.Run(), nil
}

// Up brings up the shared stack without running anything.
//
// `inf up` uses it to pre-warm, so the test binaries in a run adopt one instance
// instead of racing to create it. Everything it starts is shared, so nothing here
// owns a container: only `inf down` stops them.
func Up(ctx context.Context) error {
	_, owned, err := bringUp(ctx, Shared, &config{}, "")
	if err != nil {
		return err
	}
	if len(owned) > 0 {
		return fmt.Errorf("harness: Up started %d package-scoped containers, which it cannot own", len(owned))
	}
	return nil
}

// bringUp starts the modules a profile asks for and prepares the instance.
//
// Returns the handles this caller owns, which is only ever the package-scoped ones.
// Shared containers deliberately outlive the run so a second `go test` adopts them.
func bringUp(ctx context.Context, profile Profile, cfg *config, pkg string) (*Stack, []infra.Handle, error) {
	log := infra.NewLogger()

	root, err := infra.RepoRoot()
	if err != nil {
		return nil, nil, err
	}
	img, err := infisical.ResolveImage(ctx, root, log)
	if err != nil {
		return nil, nil, err
	}
	fnImg, err := fakenet.ResolveImage(ctx, root, log)
	if err != nil {
		return nil, nil, err
	}

	caFile, err := fakenet.PrepareCA(root)
	if err != nil {
		return nil, nil, err
	}

	if err := checkInstanceOptions(profile, cfg); err != nil {
		return nil, nil, err
	}
	mods, scopes := profile.modules(img, fnImg, caFile, infisicalOptions(cfg), cfg.extra...)
	plan, err := infra.Resolve(mods, scopes)
	if err != nil {
		return nil, nil, err
	}

	runner := infra.NewRunner(infra.Workspace(), log)
	if err := runner.Network(ctx, infra.NetworkName); err != nil {
		return nil, nil, err
	}

	// One network for everything, including Isolated packages. fakenet is reached at
	// a fixed address on it, and an Isolated package's containers are
	// package-qualified by name, so isolation is about instance state rather than the
	// network.
	stackNet := infra.NetworkName

	handles := map[infra.ModuleKey]infra.Handle{}
	var owned []infra.Handle

	for _, mod := range plan.Modules() {
		scope := plan.Scope(mod.Key())
		name := mod.Name()
		name.Scope = scope
		if scope == infra.Package {
			name.ScopeID = pkg
		}

		h, err := mod.Start(ctx, infra.NewDeps(handles, stackNet, infra.Workspace(), name, runner, log))
		if err != nil {
			stopAll(ctx, owned)
			return nil, nil, err
		}
		handles[mod.Key()] = h

		if scope != infra.Shared {
			owned = append(owned, h)
		}
	}

	app := handles[infisical.Key].(*infisical.Handle)
	stack := &Stack{profile: profile, modules: handles, log: log, pkg: pkg, app: app, defaultPlan: cfg.plan}

	if stack.root, err = infisical.Bootstrap(ctx, app.BaseURL(infra.External)); err != nil {
		stopAll(ctx, owned)
		return nil, nil, err
	}
	return stack, owned, nil
}

func stopAll(ctx context.Context, handles []infra.Handle) {
	for i := len(handles) - 1; i >= 0; i-- {
		_ = handles[i].Stop(context.WithoutCancel(ctx))
	}
}

// From returns the stack this package's TestMain built.
func From(t *testing.T) *Stack {
	t.Helper()
	if current == nil {
		t.Fatal("harness: no stack. Add a TestMain to this package:\n\n" +
			"\tfunc TestMain(m *testing.M) { harness.Main(m, harness.Shared) }")
	}
	return current
}

// App is the running Infisical.
func (s *Stack) App() *infisical.Handle { return s.app }

// Require returns a module handle, or fails the test naming the option to add.
func (s *Stack) Require(t *testing.T, key infra.ModuleKey, option string) infra.Handle {
	t.Helper()
	h, ok := s.modules[key]
	if !ok {
		t.Fatalf("%s: this test needs the %q module.\nAdd %s to harness.Main in %s.",
			s.pkg, key, option, filepath.Base(s.mainFile))
	}
	return h
}

// packageNameFor derives a container-name fragment from the TestMain file, so an
// Isolated package's containers cannot be adopted by a different one.
func packageNameFor(mainFile string) string {
	root, err := infra.RepoRoot()
	if err != nil {
		return infra.Sanitize(filepath.Base(filepath.Dir(mainFile)))
	}
	dir := filepath.Dir(mainFile)
	if rel, err := filepath.Rel(filepath.Join(root, "tests"), dir); err == nil {
		return infra.Sanitize(rel)
	}
	return infra.Sanitize(strings.TrimPrefix(dir, root))
}

// InstanceAdmin returns a principal that passes verifyInstanceAdmin.
//
// Only under Isolated. Instance configuration is global: a Shared-profile test that
// disabled signup or changed the encryption strategy would break every other package
// adopting the same container, and it would break them somewhere else, later, in a
// test that looks unrelated. Isolated gives the package its own instance, so the
// blast radius is the package.
//
// Prefers the bootstrap identity, which carries no user-level state a test could
// corrupt. An adopted instance cannot produce one -- the client secret is shown once,
// by the process that bootstrapped -- so there it falls back to the root user, who is
// a super admin in their own right (InstanceAdminAccess accepts either).
func (s *Stack) InstanceAdmin(t *testing.T) *Principal {
	t.Helper()
	if s.profile != Isolated {
		t.Fatalf("%s: InstanceAdmin needs harness.Isolated.\n"+
			"Instance configuration is global, so writing it from a Shared package would "+
			"change the instance every other package is using.\n"+
			"Change TestMain in %s to harness.Main(m, harness.Isolated).",
			s.pkg, filepath.Base(s.mainFile))
	}

	s.adminOnce.Do(func() {
		ip := newIP()
		token := s.root.MachineIdentityToken
		if token == "" {
			token = s.rootToken(t, ip)
		}
		s.instanceAdmin = &Principal{
			Kind:  MachineIdentity,
			ID:    s.root.MachineIdentityID,
			Name:  "instance-admin",
			Token: token,
			API:   s.client(t, token, ip),
			ip:    ip,
		}
		if s.root.MachineIdentityToken == "" {
			s.instanceAdmin.Kind = User
			s.instanceAdmin.ID = s.root.UserID
			s.instanceAdmin.Email = s.root.Email
		}
	})
	return s.instanceAdmin
}
