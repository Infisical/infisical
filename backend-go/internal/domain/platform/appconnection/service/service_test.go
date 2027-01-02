package service_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnection/credschema"
	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/domain/platform/appconnection/service"
	appconnectiontest "github.com/infisical/api/internal/domain/platform/appconnection/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// The test providers stand in for real ones; provider packages are not imported here, so these
// names are free in the registry.
const (
	plainProvider   = models.ProviderOpenAI
	gatewayProvider = models.ProviderKubernetes
	otherProvider   = models.ProviderSentinelOne
	paidProvider    = models.ProviderOCI
)

var validated []registry.ValidateInput

func init() {
	validate := func(_ context.Context, _ *registry.Deps, in *registry.ValidateInput) (models.Credentials, error) {
		validated = append(validated, *in)
		if in.Credentials["apiKey"] == "bad" {
			return nil, errutil.BadRequest("Unable to validate connection: invalid API key")
		}
		return in.Credentials, nil
	}
	apiKey := credschema.Object{Fields: []credschema.Field{{Name: "apiKey", Kind: credschema.String, Optional: true}}}
	for _, app := range []models.Provider{plainProvider, otherProvider, paidProvider} {
		registry.Register(registry.Definition{
			App: app, Methods: []registry.Method{{Method: "api-key", Name: "API Key", Credentials: apiKey}}, Validate: validate,
		})
	}
	registry.Register(registry.Definition{
		App: gatewayProvider, SupportsGateways: true,
		Methods:  []registry.Method{{Method: "gateway-kubernetes-auth", Name: "Gateway Kubernetes Auth", Credentials: apiKey, AuthenticatesAsGateway: true}},
		Validate: validate,
	})
}

type checker struct {
	denied      map[service.Action]bool
	deniedIDs   map[string]bool
	denyGateway bool
}

func (c *checker) Can(action service.Action, connectionID string) bool {
	return !c.denied[action] && !c.deniedIDs[connectionID]
}

func (c *checker) Assert(action service.Action, connectionID string) error {
	if c.Can(action, connectionID) {
		return nil
	}
	return errutil.Forbidden("You are not allowed to %s on app-connections", action)
}

func (c *checker) AssertAttachGateways() error {
	if c.denyGateway {
		return errutil.Forbidden("You are not allowed to attach-gateways on gateway")
	}
	return nil
}

type permissions struct {
	org      *checker
	projects map[string]*checker
}

func (p *permissions) Org(context.Context, *auth.Identity, uuid.UUID) (service.Checker, error) {
	return p.org, nil
}

func (p *permissions) Project(_ context.Context, _ *auth.Identity, projectID string) (service.Checker, error) {
	if c, ok := p.projects[projectID]; ok {
		return c, nil
	}
	return &checker{denied: map[service.Action]bool{
		service.ActionRead: true, service.ActionCreate: true, service.ActionEdit: true, service.ActionDelete: true, service.ActionConnect: true,
	}}, nil
}

type projects map[string]models.ProjectType

func (p projects) FindProjectType(_ context.Context, projectID string) (models.ProjectType, bool, error) {
	projectType, found := p[projectID]
	return projectType, found, nil
}

// reverseCipher is reversible and visibly not the plaintext.
type reverseCipher struct{}

func reverse(in []byte) []byte {
	out := make([]byte, len(in))
	for i, b := range in {
		out[len(in)-1-i] = b
	}
	return out
}

func (reverseCipher) Encrypt(_ context.Context, _ models.Scope, plaintext []byte) ([]byte, error) {
	return reverse(plaintext), nil
}

func (reverseCipher) Decrypt(_ context.Context, _ models.Scope, ciphertext []byte) ([]byte, error) {
	return reverse(ciphertext), nil
}

type plan struct {
	features service.PlanFeatures
	limit    int
}

func (p *plan) Features(context.Context, uuid.UUID) (service.PlanFeatures, error) {
	return p.features, nil
}

func (p *plan) AssertAppConnectionsWithin(ctx context.Context, _ uuid.UUID, used func(context.Context) (int, error), describe func(int) string) error {
	if p.limit == 0 {
		return nil
	}
	count, err := used(ctx)
	if err != nil {
		return err
	}
	if count+1 > p.limit {
		return errutil.BadRequest("%s", describe(p.limit)).WithName("ResourceLimitExceeded")
	}
	return nil
}

type gateways struct {
	attached     []uuid.UUID
	poolGateway  uuid.UUID
	unattachable bool
}

func (g *gateways) AssertAttachable(_ context.Context, gatewayID, _ uuid.UUID) error {
	if g.unattachable {
		return errutil.NotFound("Gateway with ID %s not found for org", gatewayID)
	}
	g.attached = append(g.attached, gatewayID)
	return nil
}

func (g *gateways) AssertPoolAttachable(context.Context, *auth.Identity, uuid.UUID, uuid.UUID) error {
	return nil
}

func (g *gateways) RunWithPoolFailover(ctx context.Context, _ uuid.UUID, _ models.Method, work func(context.Context, uuid.UUID) error) (uuid.UUID, error) {
	return g.poolGateway, work(ctx, g.poolGateway)
}

type gitHubApps map[string]bool

func (g gitHubApps) IsOrgApp(_ context.Context, id string, _ uuid.UUID) (bool, error) {
	return g[id], nil
}

type fixture struct {
	t        *testing.T
	svc      *service.Service
	store    *appconnectiontest.FakeStore
	usage    *appconnectiontest.FakeUsageStore
	perms    *permissions
	plan     *plan
	gateways *gateways
	actor    *auth.Identity
}

const projectA, projectB = "project-a", "project-b"

func newFixture(t *testing.T) *fixture {
	t.Helper()
	validated = nil
	f := &fixture{
		t:     t,
		store: appconnectiontest.NewFakeStore(), usage: appconnectiontest.NewFakeUsageStore(),
		perms:    &permissions{org: &checker{}, projects: map[string]*checker{projectA: {}, projectB: {}}},
		plan:     &plan{features: service.PlanFeatures{Gateway: true}},
		gateways: &gateways{poolGateway: uuid.New()},
		actor:    &auth.Identity{OrgID: uuid.New()},
	}
	f.actor.RootOrgID = f.actor.OrgID
	stores := service.Stores{Connections: f.store, Usage: f.usage}
	f.svc = service.New(context.Background(), discardLogger(), &service.Deps{
		Store: f.store, Tx: pgtx.NewInMemoryRunner(stores, f.store.Snapshot), Permission: f.perms,
		Projects: projects{projectA: "secret-manager", projectB: "secret-manager"}, Cipher: reverseCipher{}, Plan: f.plan,
		Gateways: f.gateways, GitHubApps: gitHubApps{},
		Providers: &registry.Deps{Env: func(context.Context) (registry.Env, error) { return registry.Env{}, nil }},
	})
	return f
}

func (f *fixture) create(t *testing.T, in service.CreateInput) *models.Revealed {
	t.Helper()
	if in.App == "" {
		in.App, in.Method = plainProvider, "api-key"
	}
	if in.Credentials == nil {
		in.Credentials = models.Credentials{"apiKey": "sk-1"}
	}
	connection, err := f.svc.Create(context.Background(), f.actor, &in)
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	return connection
}

func assertError(t *testing.T, err error, status int, message string) {
	t.Helper()
	var apiErr *errutil.Error
	if !errors.As(err, &apiErr) {
		t.Fatalf("got %v, want a %d error", err, status)
	}
	if apiErr.Status != status || !strings.Contains(apiErr.Error(), message) {
		t.Fatalf("got %d %q, want %d containing %q", apiErr.Status, apiErr.Error(), status, message)
	}
}

func TestCreate_EncryptsCredentialsAndReturnsThemRevealed(t *testing.T) {
	f := newFixture(t)
	created := f.create(t, service.CreateInput{Name: "openai"})

	stored, _ := f.store.FindByID(context.Background(), created.ID, pgtx.Primary)
	if stored == nil {
		t.Fatal("connection was not stored")
	}
	if strings.Contains(string(stored.EncryptedCredentials()), "sk-1") {
		t.Fatal("credentials were stored in plaintext")
	}
	if created.Credentials["apiKey"] != "sk-1" || created.CredentialsHash == "" || created.Version != models.CurrentVersion {
		t.Fatalf("unexpected created connection: %+v", created)
	}
	found, err := f.svc.FindByID(context.Background(), f.actor, plainProvider, created.ID, "")
	if err != nil || found.Credentials["apiKey"] != "sk-1" || found.CredentialsHash != created.CredentialsHash {
		t.Fatalf("FindByID: %+v, %v", found, err)
	}
}

func TestCreate_Rejections(t *testing.T) {
	gatewayID := uuid.New()
	cases := []struct {
		name    string
		arrange func(f *fixture)
		in      service.CreateInput
		status  int
		message string
	}{
		{name: "no org create permission", arrange: func(f *fixture) { f.perms.org.denied = map[service.Action]bool{service.ActionCreate: true} },
			status: http.StatusForbidden, message: "create"},
		{name: "no project create permission", arrange: func(f *fixture) {
			f.perms.projects[projectA].denied = map[service.Action]bool{service.ActionCreate: true}
		}, in: service.CreateInput{ProjectID: projectA}, status: http.StatusForbidden, message: "create"},
		{name: "unknown project", in: service.CreateInput{ProjectID: "missing"}, status: http.StatusNotFound, message: "Project with ID 'missing' not found"},
		{name: "invalid credentials", in: service.CreateInput{Credentials: models.Credentials{"apiKey": "bad"}},
			status: http.StatusBadRequest, message: "Unable to validate connection: invalid API key"},
		{name: "gateway and pool together", in: service.CreateInput{GatewayID: &gatewayID, GatewayPoolID: &gatewayID},
			status: http.StatusBadRequest, message: "Cannot specify both a gateway and a gateway pool"},
		{name: "gateway off plan", arrange: func(f *fixture) { f.plan.features.Gateway = false }, in: service.CreateInput{GatewayID: &gatewayID},
			status: http.StatusBadRequest, message: "Your current plan does not support gateway usage with app connections."},
		{name: "no attach-gateways permission", arrange: func(f *fixture) { f.perms.org.denyGateway = true }, in: service.CreateInput{GatewayID: &gatewayID},
			status: http.StatusForbidden, message: "attach-gateways"},
		{name: "gateway of another org", arrange: func(f *fixture) { f.gateways.unattachable = true }, in: service.CreateInput{GatewayID: &gatewayID},
			status: http.StatusNotFound, message: "Gateway with ID"},
		{name: "enterprise provider off plan", in: service.CreateInput{App: paidProvider, Method: "api-key"},
			status: http.StatusBadRequest, message: "Failed to create app connection due to plan restriction. Upgrade plan to access enterprise app connections."},
		{name: "gateway-authenticated method without a gateway", in: service.CreateInput{App: gatewayProvider, Method: "gateway-kubernetes-auth"},
			status: http.StatusBadRequest, message: "authenticate as their gateway. Set gatewayId or gatewayPoolId."},
		{name: "org tree at the plan's maximum", arrange: func(f *fixture) { f.plan.limit = 1; f.create(f.t, service.CreateInput{Name: "first"}) },
			status: http.StatusBadRequest, message: "already have the maximum of 1 app connections"},
		{name: "auto rotation", in: service.CreateInput{IsAutoRotationEnabled: true, Rotation: rotationScheduleChange(30)},
			status: http.StatusBadRequest, message: "Credential rotation is not supported"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			if tc.arrange != nil {
				tc.arrange(f)
			}
			before := f.store.Len()
			in := tc.in
			in.Name = "new-connection"
			if in.App == "" {
				in.App, in.Method = plainProvider, "api-key"
			}
			if in.Credentials == nil {
				in.Credentials = models.Credentials{"apiKey": "sk-1"}
			}
			_, err := f.svc.Create(context.Background(), f.actor, &in)
			assertError(t, err, tc.status, tc.message)
			if f.store.Len() != before {
				t.Fatalf("store has %d connections, want %d", f.store.Len(), before)
			}
		})
	}
}

func TestCreate_DuplicateNameInScopeIsRefused(t *testing.T) {
	f := newFixture(t)
	f.create(t, service.CreateInput{Name: "shared"})
	f.create(t, service.CreateInput{Name: "shared", ProjectID: projectA})

	_, err := f.svc.Create(context.Background(), f.actor, &service.CreateInput{
		Name: "shared", App: plainProvider, Method: "api-key", Credentials: models.Credentials{},
	})
	assertError(t, err, http.StatusBadRequest, `An App Connection with the name "shared" already exists`)
	if f.store.Len() != 2 {
		t.Fatalf("store has %d connections, want 2", f.store.Len())
	}
}

func TestCreate_ResourceLimit(t *testing.T) {
	t.Run("allows a connection below the plan's maximum", func(t *testing.T) {
		f := newFixture(t)
		f.plan.limit = 2
		f.create(t, service.CreateInput{Name: "first"})
		f.create(t, service.CreateInput{Name: "second"})
	})
	t.Run("does not cap connections when the plan has no cap", func(t *testing.T) {
		f := newFixture(t)
		for _, name := range []string{"a", "b", "c"} {
			f.create(t, service.CreateInput{Name: name})
		}
	})
}

func TestCreate_ValidatesThroughTheGateway(t *testing.T) {
	f := newFixture(t)
	gatewayID, poolID := uuid.New(), uuid.New()

	created := f.create(t, service.CreateInput{Name: "direct-gateway", App: gatewayProvider, Method: "gateway-kubernetes-auth", GatewayID: &gatewayID})
	if last := validated[len(validated)-1]; last.GatewayID == nil || *last.GatewayID != gatewayID {
		t.Fatalf("validated through %v, want gateway %s", last.GatewayID, gatewayID)
	}
	if created.GatewayID == nil || *created.GatewayID != gatewayID {
		t.Fatalf("stored gateway %v", created.GatewayID)
	}

	pooled := f.create(t, service.CreateInput{Name: "pooled", App: gatewayProvider, Method: "gateway-kubernetes-auth", GatewayPoolID: &poolID})
	if last := validated[len(validated)-1]; last.GatewayID == nil || *last.GatewayID != f.gateways.poolGateway {
		t.Fatalf("validated through %v, want the pool member %s", last.GatewayID, f.gateways.poolGateway)
	}
	if pooled.GatewayID != nil || pooled.GatewayPoolID == nil || *pooled.GatewayPoolID != poolID {
		t.Fatalf("stored route %v / %v, want only the pool", pooled.GatewayID, pooled.GatewayPoolID)
	}
}

func TestFindByID_Rejections(t *testing.T) {
	f := newFixture(t)
	created := f.create(t, service.CreateInput{Name: "openai", ProjectID: projectA})
	ctx := context.Background()

	_, err := f.svc.FindByID(ctx, f.actor, plainProvider, uuid.New(), "")
	assertError(t, err, http.StatusNotFound, "Could not find App Connection with ID")

	_, err = f.svc.FindByID(ctx, &auth.Identity{OrgID: uuid.New()}, plainProvider, created.ID, "")
	assertError(t, err, http.StatusNotFound, "Could not find App Connection with ID")

	_, err = f.svc.FindByID(ctx, f.actor, plainProvider, created.ID, projectB)
	assertError(t, err, http.StatusNotFound, "Could not find App Connection with ID")

	_, err = f.svc.FindByID(ctx, f.actor, otherProvider, created.ID, "")
	assertError(t, err, http.StatusBadRequest, `is not for App "sentinelone"`)

	f.perms.projects[projectA].denied = map[service.Action]bool{service.ActionRead: true}
	_, err = f.svc.FindByID(ctx, f.actor, otherProvider, created.ID, "")
	assertError(t, err, http.StatusForbidden, "read")
}

func TestFindByName(t *testing.T) {
	f := newFixture(t)
	f.create(t, service.CreateInput{Name: "openai"})
	ctx := context.Background()

	found, err := f.svc.FindByName(ctx, f.actor, plainProvider, "openai", "")
	if err != nil || found.Name != "openai" {
		t.Fatalf("FindByName: %+v, %v", found, err)
	}
	_, err = f.svc.FindByName(ctx, f.actor, plainProvider, "openai", projectA)
	assertError(t, err, http.StatusNotFound, "Could not find App Connection with name openai in project scope.")
	_, err = f.svc.FindByName(ctx, f.actor, plainProvider, "missing", "")
	assertError(t, err, http.StatusNotFound, "Could not find App Connection with name missing in organization scope.")
	_, err = f.svc.FindByName(ctx, f.actor, otherProvider, "openai", "")
	assertError(t, err, http.StatusBadRequest, `App Connection with name openai is not for App "sentinelone"`)
}

func TestList_ReturnsReadableConnectionsSortedByName(t *testing.T) {
	f := newFixture(t)
	f.create(t, service.CreateInput{Name: "beta"})
	hidden := f.create(t, service.CreateInput{Name: "hidden"})
	f.create(t, service.CreateInput{Name: "Alpha"})
	f.create(t, service.CreateInput{Name: "in-project", ProjectID: projectA})
	f.perms.org.deniedIDs = map[string]bool{hidden.ID.String(): true}
	ctx := context.Background()

	listed, err := f.svc.List(ctx, f.actor, "", "")
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	var names []string
	for _, connection := range listed {
		names = append(names, connection.Name)
	}
	if strings.Join(names, ",") != "Alpha,beta,in-project" {
		t.Fatalf("listed %v, want [Alpha beta in-project]: the org list includes its projects' connections", names)
	}

	inProject, err := f.svc.List(ctx, f.actor, plainProvider, projectA)
	if err != nil || len(inProject) != 1 || inProject[0].Name != "in-project" {
		t.Fatalf("project list: %+v, %v", inProject, err)
	}

	f.perms.org.denied = map[service.Action]bool{service.ActionRead: true}
	_, err = f.svc.List(ctx, f.actor, "", "")
	assertError(t, err, http.StatusForbidden, "read")
}

func TestUpdate_ChangesNameDescriptionAndCredentials(t *testing.T) {
	f := newFixture(t)
	created := f.create(t, service.CreateInput{Name: "openai"})
	name, description := "renamed", "used by ci"

	updated, err := f.svc.Update(context.Background(), f.actor, plainProvider, &service.UpdateInput{
		ConnectionID: created.ID, Name: &name, SetDescription: true, Description: &description, Credentials: models.Credentials{"apiKey": "sk-2"},
	}, "")
	if err != nil {
		t.Fatalf("Update: %v", err)
	}
	if updated.Name != name || updated.Description == nil || *updated.Description != description || updated.Credentials["apiKey"] != "sk-2" {
		t.Fatalf("unexpected update result: %+v", updated)
	}
	if updated.CredentialsHash == created.CredentialsHash {
		t.Fatal("credentials hash did not change with the credentials")
	}
}

func TestUpdate_Rejections(t *testing.T) {
	gatewayID := uuid.New()
	cases := []struct {
		name     string
		arrange  func(f *fixture)
		provider models.Provider
		in       service.UpdateInput
		status   int
		message  string
	}{
		{name: "no edit permission", arrange: func(f *fixture) { f.perms.org.denied = map[service.Action]bool{service.ActionEdit: true} },
			status: http.StatusForbidden, message: "edit"},
		{name: "wrong provider", provider: otherProvider, status: http.StatusBadRequest, message: `is not for App "sentinelone"`},
		{name: "invalid credentials", in: service.UpdateInput{Credentials: models.Credentials{"apiKey": "bad"}},
			status: http.StatusBadRequest, message: "Unable to validate connection: invalid API key"},
		{name: "gateway and pool together", in: service.UpdateInput{Route: models.RequestedRoute{
			Gateway: models.OptionalID{Set: true, ID: &gatewayID}, GatewayPool: models.OptionalID{Set: true, ID: &gatewayID},
		}}, status: http.StatusBadRequest, message: "Cannot specify both a gateway and a gateway pool"},
		{name: "attaching a gateway without permission", arrange: func(f *fixture) { f.perms.org.denyGateway = true },
			in:     service.UpdateInput{Route: models.RequestedRoute{Gateway: models.OptionalID{Set: true, ID: &gatewayID}}},
			status: http.StatusForbidden, message: "attach-gateways"},
		{name: "platform managed without credentials", in: service.UpdateInput{IsPlatformManagedCredentials: boolPtr(true)},
			status: http.StatusBadRequest, message: "Credentials required to transition to platform managed credentials"},
		{name: "platform managed on a provider without it", in: service.UpdateInput{IsPlatformManagedCredentials: boolPtr(true), Credentials: models.Credentials{"apiKey": "sk-2"}},
			status: http.StatusBadRequest, message: "do not support platform managed credentials"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			created := f.create(t, service.CreateInput{Name: "openai"})
			if tc.arrange != nil {
				tc.arrange(f)
			}
			provider := tc.provider
			if provider == "" {
				provider = plainProvider
			}
			in := tc.in
			in.ConnectionID = created.ID
			renamed := "renamed"
			in.Name = &renamed

			_, err := f.svc.Update(context.Background(), f.actor, provider, &in, "")
			assertError(t, err, tc.status, tc.message)

			stored, _ := f.store.FindByID(context.Background(), created.ID, pgtx.Primary)
			if stored.Name() != "openai" || string(stored.EncryptedCredentials()) != string(reverse([]byte(`{"apiKey":"sk-1"}`))) {
				t.Fatalf("connection changed by a refused update: %+v", stored.Record())
			}
		})
	}
}

func boolPtr(v bool) *bool { return &v }

func TestUpdate_GatewayAuthenticatedConnection(t *testing.T) {
	gatewayID, otherGatewayID := uuid.New(), uuid.New()
	setup := func(t *testing.T) (*fixture, *models.Revealed) {
		f := newFixture(t)
		created := f.create(t, service.CreateInput{Name: "k8s", App: gatewayProvider, Method: "gateway-kubernetes-auth", GatewayID: &gatewayID})
		validated = nil
		return f, created
	}
	move := func(id *uuid.UUID) models.RequestedRoute {
		return models.RequestedRoute{Gateway: models.OptionalID{Set: true, ID: id}}
	}

	t.Run("cannot have its gateway removed", func(t *testing.T) {
		f, created := setup(t)
		_, err := f.svc.Update(context.Background(), f.actor, gatewayProvider, &service.UpdateInput{ConnectionID: created.ID, Route: move(nil)}, "")
		assertError(t, err, http.StatusBadRequest, "gateway")
		stored, _ := f.store.FindByID(context.Background(), created.ID, pgtx.Primary)
		if route := stored.Route(); route.GatewayID == nil || *route.GatewayID != gatewayID {
			t.Fatalf("gateway changed to %v", route.GatewayID)
		}
	})
	t.Run("validates a different gateway even when no credentials are sent", func(t *testing.T) {
		f, created := setup(t)
		updated, err := f.svc.Update(context.Background(), f.actor, gatewayProvider, &service.UpdateInput{ConnectionID: created.ID, Route: move(&otherGatewayID)}, "")
		if err != nil {
			t.Fatalf("Update: %v", err)
		}
		if len(validated) != 1 || validated[0].GatewayID == nil || *validated[0].GatewayID != otherGatewayID {
			t.Fatalf("validated %+v, want once through %s", validated, otherGatewayID)
		}
		if updated.GatewayID == nil || *updated.GatewayID != otherGatewayID {
			t.Fatalf("gateway is %v", updated.GatewayID)
		}
	})
	t.Run("is not validated again when the gateway stays the same", func(t *testing.T) {
		f, created := setup(t)
		name := "renamed"
		if _, err := f.svc.Update(context.Background(), f.actor, gatewayProvider, &service.UpdateInput{ConnectionID: created.ID, Name: &name, Route: move(&gatewayID)}, ""); err != nil {
			t.Fatalf("Update: %v", err)
		}
		if len(validated) != 0 {
			t.Fatalf("validated %d times, want 0", len(validated))
		}
	})
}

func TestDelete(t *testing.T) {
	ctx := context.Background()
	t.Run("deletes the connection after its guards", func(t *testing.T) {
		f := newFixture(t)
		created := f.create(t, service.CreateInput{Name: "openai"})
		deleted, err := f.svc.Delete(ctx, f.actor, plainProvider, created.ID, "")
		if err != nil || deleted.ID != created.ID || f.store.Len() != 0 {
			t.Fatalf("Delete: %+v, %v, %d left", deleted, err, f.store.Len())
		}
	})

	refusals := []struct {
		name    string
		app     models.Provider
		arrange func(f *fixture, id uuid.UUID)
		message string
	}{
		{name: "an external CA validates domains through it", arrange: func(f *fixture, id uuid.UUID) { f.usage.ExternalCAs[id] = true },
			message: "one or more external certificate authorities validate domains in DNS zones linked through it"},
		{name: "a pending request still has DNS validation records on it", arrange: func(f *fixture, id uuid.UUID) {
			f.usage.PendingCertificateRequests[id] = []string{"req-1"}
		}, message: "because a pending certificate request still has DNS validation records created through it (req-1). Wait"},
		{name: "names three pending requests and says there are more", arrange: func(f *fixture, id uuid.UUID) {
			f.usage.PendingCertificateRequests[id] = []string{"req-1", "req-2", "req-3", "req-4", "req-5"}
		}, message: "because pending certificate requests still have DNS validation records created through it (req-1, req-2, req-3, and more)."},
		{name: "a PAM account template checks devices with it", app: otherProvider, arrange: func(f *fixture, id uuid.UUID) {
			f.usage.DevicePostureTemplates[id] = []string{"prod-linux"}
		}, message: "because the PAM account template prod-linux check devices with it."},
		{name: "unrevoked honey tokens still use it", arrange: func(f *fixture, id uuid.UUID) { f.usage.UnrevokedHoneyTokens[id] = 2 },
			message: "because 2 honey tokens still use it."},
		{name: "no delete permission", arrange: func(f *fixture, _ uuid.UUID) {
			f.perms.org.denied = map[service.Action]bool{service.ActionDelete: true}
		}, message: "delete"},
	}
	for _, tc := range refusals {
		t.Run("refuses when "+tc.name, func(t *testing.T) {
			f := newFixture(t)
			app := tc.app
			if app == "" {
				app = plainProvider
			}
			created := f.create(t, service.CreateInput{Name: "in-use", App: app, Method: "api-key"})
			tc.arrange(f, created.ID)
			_, err := f.svc.Delete(ctx, f.actor, app, created.ID, "")
			if err == nil || !strings.Contains(err.Error(), tc.message) {
				t.Fatalf("got %v, want an error containing %q", err, tc.message)
			}
			if f.store.Len() != 1 {
				t.Fatal("the connection was deleted")
			}
		})
	}
}

func rotationScheduleChange(days int) *models.RotationScheduleChange {
	return &models.RotationScheduleChange{Interval: &days, At: &models.RotateAtUTC{}}
}

func TestRotateCredentials_RejectsUnconfiguredConnections(t *testing.T) {
	f := newFixture(t)
	created := f.create(t, service.CreateInput{Name: "openai"})
	_, err := f.svc.RotateCredentials(context.Background(), f.actor, plainProvider, created.ID, "")
	assertError(t, err, http.StatusNotFound, "Credential rotation is not configured for this connection")
}

func discardLogger() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }
