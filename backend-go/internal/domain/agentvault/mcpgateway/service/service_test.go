package service_test

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/agentvault/mcpgateway/models"
	"github.com/infisical/api/internal/domain/agentvault/mcpgateway/service"
	mcpgatewaytest "github.com/infisical/api/internal/domain/agentvault/mcpgateway/testing"
	proxymodels "github.com/infisical/api/internal/domain/agentvault/proxy/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const projectID = "8b0ed0a1-7d3c-4bd4-9c9c-1c0f3a1f2a11"

var orgID = uuid.New()

type fakes struct {
	store     *mcpgatewaytest.FakeStore
	sessions  *mcpgatewaytest.FakeAppSessions
	actions   service.Actions
	nonMember bool
	noMethod  bool
	bound     []uuid.UUID
	dropped   []uuid.UUID
}

func (f *fakes) McpGatewayActions(context.Context, *auth.Identity, string) (service.Actions, error) {
	if f.nonMember {
		return nil, &errutil.Error{Status: 404, Name: "ProjectMembershipNotFound", Message: "not a member"}
	}
	return f.actions, nil
}

func (f *fakes) Resolve(_ context.Context, _ string, id *string) (string, error) {
	if id != nil && *id != projectID {
		return "", errutil.NotFound("Agent Vault project with ID '%s' not found in this organization", *id)
	}
	return projectID, nil
}

func (f *fakes) ProjectOfMcpGateway(ctx context.Context, _ string, id uuid.UUID) (string, error) {
	g, _ := f.store.FindInProject(ctx, id, projectID, pgtx.Primary)
	if g == nil {
		return "", nil
	}
	return projectID, nil
}

func (f *fakes) HasMethod(context.Context, uuid.UUID) (bool, error) { return !f.noMethod, nil }

func (f *fakes) IssueProxyToken(id uuid.UUID, _ string, version int) (string, error) {
	return fmt.Sprintf("token:%s:%d", id, version), nil
}

func (f *fakes) BindToken(_ context.Context, id uuid.UUID) error {
	f.bound = append(f.bound, id)
	return nil
}

func (f *fakes) DropPendingTokens(_ context.Context, id uuid.UUID) error {
	f.dropped = append(f.dropped, id)
	return nil
}

var adminActions = service.Actions{
	service.ActionRead: true, service.ActionCreate: true, service.ActionEdit: true,
	service.ActionDelete: true, service.ActionIssueToken: true, service.ActionRevoke: true,
}

var secureInstance = models.Instance{SiteURL: "https://app.infisical.com", ManagedEnabled: true}

func newService(t *testing.T, instance models.Instance) (*service.Service, *fakes) {
	t.Helper()
	f := &fakes{store: mcpgatewaytest.NewFakeStore(), sessions: mcpgatewaytest.NewFakeAppSessions(), actions: adminActions}
	f.store.ProjectOrgs[projectID] = orgID.String()
	snapshot := func() func() {
		restoreStore, restoreSessions := f.store.Snapshot(), f.sessions.Snapshot()
		return func() { restoreStore(); restoreSessions() }
	}
	svc := service.New(t.Context(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Tx:            pgtx.NewInMemoryRunner(service.Stores{Gateways: f.store, Sessions: f.sessions}, snapshot),
		Gateways:      f.store,
		Projects:      f,
		Permission:    f,
		AuthMethods:   f,
		AuthMethodsTx: func(*pgtx.Tx) service.AuthMethodsTx { return f },
		Instance:      instance,
	})
	return svc, f
}

func rootActor() *auth.Identity {
	return &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: orgID, RootOrgID: orgID}
}

func createGateway(t *testing.T, svc *service.Service, name, publicURL string) *models.Gateway {
	t.Helper()
	created, err := svc.Create(t.Context(), rootActor(), service.CreateInput{Name: name, PublicURL: publicURL})
	if err != nil {
		t.Fatal(err)
	}
	return created.Gateway
}

func assertErr(t *testing.T, err error, status int, contains string) {
	t.Helper()
	var apiErr *errutil.Error
	if !errors.As(err, &apiErr) || apiErr.Status != status || !strings.Contains(apiErr.Message, contains) {
		t.Fatalf("want %d containing %q, got %v", status, contains, err)
	}
}

func TestCreate(t *testing.T) {
	t.Run("stores the canonical URL and issues a token", func(t *testing.T) {
		svc, f := newService(t, secureInstance)
		created, err := svc.Create(t.Context(), rootActor(), service.CreateInput{Name: "apps", PublicURL: "https://MCP.Example.com:443/"})
		if err != nil {
			t.Fatal(err)
		}
		g := created.Gateway
		if *g.PublicURL() != "https://mcp.example.com" || g.TokenVersion() != 1 || g.IsManaged() || g.PollInterval() != 60 {
			t.Fatalf("unexpected gateway %+v", g.Record())
		}
		if created.Token != fmt.Sprintf("token:%s:1", g.ID()) || len(f.bound) != 1 || f.bound[0] != g.ID() {
			t.Fatalf("token %q bound %v", created.Token, f.bound)
		}
	})

	t.Run("the cap counts MCP gateways, and the refused one leaves nothing", func(t *testing.T) {
		svc, f := newService(t, secureInstance)
		for i := range proxymodels.MaxPerProject {
			createGateway(t, svc, fmt.Sprintf("gw-%d", i), fmt.Sprintf("https://gw-%d.example.com", i))
		}
		_, err := svc.Create(t.Context(), rootActor(), service.CreateInput{Name: "one-more", PublicURL: "https://more.example.com"})
		assertErr(t, err, 400, "up to 10 MCP gateways per project")
		if f.store.Len() != proxymodels.MaxPerProject {
			t.Fatalf("len %d", f.store.Len())
		}
	})

	t.Run("a URL another MCP gateway in the org uses is a 409 naming its project", func(t *testing.T) {
		svc, f := newService(t, secureInstance)
		createGateway(t, svc, "first", "https://mcp.example.com")
		_, err := svc.Create(t.Context(), rootActor(), service.CreateInput{Name: "second", PublicURL: "https://mcp.example.com"})
		assertErr(t, err, 409, "is already used by an MCP gateway in project '"+projectID+"'")
		if f.store.Len() != 1 || len(f.bound) != 1 {
			t.Fatalf("len %d bound %v", f.store.Len(), f.bound)
		}
	})

	refusals := []struct {
		name     string
		instance models.Instance
		actor    *auth.Identity
		url      string
		status   int
		message  string
	}{
		{"a sub-organization's project", secureInstance, &auth.Identity{Actor: auth.ActorTypeUser, OrgID: orgID, RootOrgID: uuid.New()}, "https://mcp.example.com", 400, "only available in the parent organization's projects"},
		{"without SITE_URL", models.Instance{}, rootActor(), "https://mcp.example.com", 400, "Set SITE_URL on the Infisical server"},
		{"Infisical's own address on plain HTTP", models.Instance{SiteURL: "http://infisical.internal"}, rootActor(), "https://mcp.example.com", 400, "Set SITE_URL to an https:// address"},
		{"a URL with a path", secureInstance, rootActor(), "https://mcp.example.com/mcp", 400, "must be only the address, with no path"},
		{"plain http off loopback", secureInstance, rootActor(), "http://mcp.example.com", 400, "must be an https address"},
		{"Infisical's own address", secureInstance, rootActor(), "https://app.infisical.com", 400, "is Infisical's own address"},
		{"a host that isn't plain", secureInstance, rootActor(), "https://mcp_$(id).example.com", 400, "plain host name"},
	}
	for _, tc := range refusals {
		t.Run("refuses "+tc.name, func(t *testing.T) {
			svc, f := newService(t, tc.instance)
			_, err := svc.Create(t.Context(), tc.actor, service.CreateInput{Name: "apps", PublicURL: tc.url})
			assertErr(t, err, tc.status, tc.message)
			if f.store.Len() != 0 || len(f.bound) != 0 {
				t.Fatalf("a refused create left state: len %d bound %v", f.store.Len(), f.bound)
			}
		})
	}

	t.Run("a duplicate name is refused", func(t *testing.T) {
		svc, f := newService(t, secureInstance)
		createGateway(t, svc, "apps", "https://a.example.com")
		_, err := svc.Create(t.Context(), rootActor(), service.CreateInput{Name: "apps", PublicURL: "https://b.example.com"})
		assertErr(t, err, 400, "An MCP gateway named 'apps' already exists in this project")
		if f.store.Len() != 1 {
			t.Fatalf("len %d", f.store.Len())
		}
	})

	t.Run("without create permission", func(t *testing.T) {
		svc, f := newService(t, secureInstance)
		f.actions = service.Actions{service.ActionRead: true}
		_, err := svc.Create(t.Context(), rootActor(), service.CreateInput{Name: "apps", PublicURL: "https://a.example.com"})
		assertErr(t, err, 403, "")
		if f.store.Len() != 0 {
			t.Fatalf("len %d", f.store.Len())
		}
	})
}

func TestUpdatePublicURL(t *testing.T) {
	t.Run("stores the canonical URL and revokes the gateway's app sessions, counting them", func(t *testing.T) {
		svc, f := newService(t, secureInstance)
		g := createGateway(t, svc, "apps", "https://old.example.com")
		f.sessions.Active[g.ID()] = 3
		url := "https://NEW.example.com/"
		updated, err := svc.Update(t.Context(), rootActor(), g.ID(), service.UpdateInput{PublicURL: &url})
		if err != nil {
			t.Fatal(err)
		}
		if *updated.Gateway.PublicURL() != "https://new.example.com" || updated.DisconnectedAppSessionCount == nil || *updated.DisconnectedAppSessionCount != 3 {
			t.Fatalf("unexpected %+v %v", updated.Gateway.Record(), updated.DisconnectedAppSessionCount)
		}
	})

	t.Run("a URL another MCP gateway in the org uses is a 409 and changes nothing", func(t *testing.T) {
		svc, f := newService(t, secureInstance)
		createGateway(t, svc, "taken", "https://taken.example.com")
		g := createGateway(t, svc, "apps", "https://old.example.com")
		f.sessions.Active[g.ID()] = 2
		url := "https://taken.example.com"
		_, err := svc.Update(t.Context(), rootActor(), g.ID(), service.UpdateInput{PublicURL: &url})
		assertErr(t, err, 409, "is already used by an MCP gateway")
		rec, _ := f.store.Get(g.ID())
		if *rec.PublicURL != "https://old.example.com" || f.sessions.Active[g.ID()] != 2 {
			t.Fatalf("a refused update changed state: %+v %v", rec, f.sessions.Active)
		}
	})

	t.Run("saving the same URL disconnects nothing", func(t *testing.T) {
		svc, f := newService(t, secureInstance)
		g := createGateway(t, svc, "apps", "https://same.example.com")
		f.sessions.Active[g.ID()] = 2
		url := "https://same.example.com"
		updated, err := svc.Update(t.Context(), rootActor(), g.ID(), service.UpdateInput{PublicURL: &url})
		if err != nil || updated.DisconnectedAppSessionCount != nil || f.sessions.Active[g.ID()] != 2 {
			t.Fatalf("%v %v %v", err, updated, f.sessions.Active)
		}
	})

	t.Run("a settings-only update disconnects nothing", func(t *testing.T) {
		svc, f := newService(t, secureInstance)
		g := createGateway(t, svc, "apps", "https://same.example.com")
		f.sessions.Active[g.ID()] = 2
		interval := 30
		updated, err := svc.Update(t.Context(), rootActor(), g.ID(), service.UpdateInput{PollInterval: &interval})
		if err != nil || updated.Gateway.PollInterval() != 30 || updated.DisconnectedAppSessionCount != nil || f.sessions.Active[g.ID()] != 2 {
			t.Fatalf("%v %+v", err, updated)
		}
	})

	t.Run("refuses a sub-organization's MCP gateway and changes nothing", func(t *testing.T) {
		svc, f := newService(t, secureInstance)
		g := createGateway(t, svc, "apps", "https://old.example.com")
		url := "https://new.example.com"
		_, err := svc.Update(t.Context(), &auth.Identity{Actor: auth.ActorTypeUser, OrgID: orgID, RootOrgID: uuid.New()}, g.ID(), service.UpdateInput{PublicURL: &url})
		assertErr(t, err, 400, "not in a sub-organization")
		if rec, _ := f.store.Get(g.ID()); *rec.PublicURL != "https://old.example.com" {
			t.Fatalf("changed: %+v", rec)
		}
	})

	t.Run("a self-hosted gateway can't be disabled", func(t *testing.T) {
		svc, f := newService(t, secureInstance)
		g := createGateway(t, svc, "apps", "https://old.example.com")
		off := false
		_, err := svc.Update(t.Context(), rootActor(), g.ID(), service.UpdateInput{Enabled: &off})
		assertErr(t, err, 400, "Only the managed MCP gateway can be disabled")
		if rec, _ := f.store.Get(g.ID()); !rec.Enabled {
			t.Fatal("disabled")
		}
	})
}

func TestDelete(t *testing.T) {
	svc, f := newService(t, secureInstance)
	g := createGateway(t, svc, "apps", "https://a.example.com")
	f.sessions.Active[g.ID()] = 4
	deleted, err := svc.Delete(t.Context(), rootActor(), g.ID())
	if err != nil || deleted.DisconnectedAppSessionCount != 4 || deleted.Gateway.Name() != "apps" || f.store.Len() != 0 {
		t.Fatalf("%v %+v len %d", err, deleted, f.store.Len())
	}
}

func managedGateway(t *testing.T, svc *service.Service) *models.Gateway {
	t.Helper()
	listed, err := svc.List(t.Context(), rootActor(), service.ListInput{Limit: 20})
	if err != nil {
		t.Fatal(err)
	}
	for _, g := range listed.Gateways {
		if g.IsManaged() {
			return g
		}
	}
	t.Fatal("no managed gateway")
	return nil
}

func TestManagedRefusals(t *testing.T) {
	t.Run("a token, without advice that only fits stopping it", func(t *testing.T) {
		svc, _ := newService(t, secureInstance)
		_, err := svc.RotateToken(t.Context(), rootActor(), managedGateway(t, svc).ID())
		assertErr(t, err, 400, "can't be given a token. Infisical runs it, so it has no token to rotate.")
	})

	t.Run("revoke and delete", func(t *testing.T) {
		svc, f := newService(t, secureInstance)
		g := managedGateway(t, svc)
		_, err := svc.RevokeAccess(t.Context(), rootActor(), g.ID())
		assertErr(t, err, 400, "The managed MCP gateway can't be revoked. Disable it instead")
		_, err = svc.Delete(t.Context(), rootActor(), g.ID())
		assertErr(t, err, 400, "The managed MCP gateway can't be deleted. Disable it instead")
		if f.store.Len() != 1 || len(f.dropped) != 0 {
			t.Fatalf("len %d dropped %v", f.store.Len(), f.dropped)
		}
	})

	for _, tc := range []struct {
		name string
		in   service.UpdateInput
	}{
		{"name", service.UpdateInput{Name: new("renamed")}},
		{"publicUrl", service.UpdateInput{PublicURL: new("https://mcp.example.com")}},
		{"pollInterval", service.UpdateInput{PollInterval: new(30)}},
	} {
		t.Run("a change to its "+tc.name, func(t *testing.T) {
			svc, f := newService(t, secureInstance)
			g := managedGateway(t, svc)
			_, err := svc.Update(t.Context(), rootActor(), g.ID(), tc.in)
			assertErr(t, err, 400, "are set by Infisical and can't be changed")
			if rec, _ := f.store.Get(g.ID()); rec.Name != models.ManagedName || rec.PollInterval != 60 || rec.PublicURL != nil {
				t.Fatalf("changed: %+v", rec)
			}
		})
	}

	t.Run("it can be disabled", func(t *testing.T) {
		svc, _ := newService(t, secureInstance)
		off := false
		updated, err := svc.Update(t.Context(), rootActor(), managedGateway(t, svc).ID(), service.UpdateInput{Enabled: &off})
		if err != nil || updated.Gateway.Enabled() {
			t.Fatalf("%v %+v", err, updated)
		}
	})

	t.Run("with the instance's switch off it is a 404", func(t *testing.T) {
		svc, f := newService(t, secureInstance)
		g := managedGateway(t, svc)
		svcOff := service.New(t.Context(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
			Tx:       pgtx.NewInMemoryRunner(service.Stores{Gateways: f.store, Sessions: f.sessions}, f.store.Snapshot),
			Gateways: f.store, Projects: f, Permission: f, AuthMethods: f,
			AuthMethodsTx: func(*pgtx.Tx) service.AuthMethodsTx { return f },
			Instance:      models.Instance{SiteURL: secureInstance.SiteURL},
		})
		disable := false
		_, err := svcOff.Update(t.Context(), rootActor(), g.ID(), service.UpdateInput{Enabled: &disable})
		assertErr(t, err, 404, fmt.Sprintf("MCP gateway with ID '%s' not found", g.ID()))
		listed, err := svcOff.List(t.Context(), rootActor(), service.ListInput{Limit: 20})
		if err != nil || listed.Total != 0 {
			t.Fatalf("%v %+v", err, listed)
		}
	})
}

func TestLookups(t *testing.T) {
	t.Run("an unknown ID is a 404", func(t *testing.T) {
		svc, _ := newService(t, secureInstance)
		id := uuid.New()
		_, err := svc.Delete(t.Context(), rootActor(), id)
		assertErr(t, err, 404, fmt.Sprintf("MCP gateway with ID '%s' not found", id))
	})

	t.Run("a non-member gets the gateway's 404", func(t *testing.T) {
		svc, f := newService(t, secureInstance)
		g := createGateway(t, svc, "apps", "https://a.example.com")
		f.nonMember = true
		_, err := svc.RotateToken(t.Context(), rootActor(), g.ID())
		assertErr(t, err, 404, "not found")
		if rec, _ := f.store.Get(g.ID()); rec.TokenVersion != 1 {
			t.Fatalf("rotated: %+v", rec)
		}
	})

	t.Run("a member without the action is a 403 and changes nothing", func(t *testing.T) {
		svc, f := newService(t, secureInstance)
		g := createGateway(t, svc, "apps", "https://a.example.com")
		f.actions = service.Actions{service.ActionRead: true}
		_, err := svc.Delete(t.Context(), rootActor(), g.ID())
		assertErr(t, err, 403, "")
		if f.store.Len() != 1 {
			t.Fatal("deleted")
		}
	})
}

func TestList(t *testing.T) {
	t.Run("a project missing its managed MCP gateway gets it when the list is read", func(t *testing.T) {
		svc, f := newService(t, secureInstance)
		createGateway(t, svc, "apps", "https://a.example.com")
		listed, err := svc.List(t.Context(), rootActor(), service.ListInput{Limit: 20})
		if err != nil || listed.Total != 2 || !listed.Gateways[0].IsManaged() || !listed.ShowsSettings {
			t.Fatalf("%v %+v", err, listed)
		}
		if _, err := svc.List(t.Context(), rootActor(), service.ListInput{Limit: 20}); err != nil || f.store.Len() != 2 {
			t.Fatalf("second list: %v len %d", err, f.store.Len())
		}
	})

	t.Run("with the instance's switch off nothing is created", func(t *testing.T) {
		svc, f := newService(t, models.Instance{SiteURL: secureInstance.SiteURL})
		listed, err := svc.List(t.Context(), rootActor(), service.ListInput{Limit: 20})
		if err != nil || listed.Total != 0 || f.store.Len() != 0 {
			t.Fatalf("%v %+v", err, listed)
		}
	})

	t.Run("a member sees only what connecting an app needs", func(t *testing.T) {
		svc, f := newService(t, secureInstance)
		f.actions = service.Actions{service.ActionRead: true}
		listed, err := svc.List(t.Context(), rootActor(), service.ListInput{Limit: 20})
		if err != nil || listed.ShowsSettings {
			t.Fatalf("%v %+v", err, listed)
		}
	})
}

func TestRotateAndRevoke(t *testing.T) {
	t.Run("rotating bumps the version and returns a new token", func(t *testing.T) {
		svc, _ := newService(t, secureInstance)
		g := createGateway(t, svc, "apps", "https://a.example.com")
		rotated, err := svc.RotateToken(t.Context(), rootActor(), g.ID())
		if err != nil || rotated.Gateway.TokenVersion() != 2 || rotated.Token != fmt.Sprintf("token:%s:2", g.ID()) {
			t.Fatalf("%v %+v", err, rotated)
		}
	})

	t.Run("revoking drops pending tokens and bumps the version", func(t *testing.T) {
		svc, f := newService(t, secureInstance)
		g := createGateway(t, svc, "apps", "https://a.example.com")
		revoked, err := svc.RevokeAccess(t.Context(), rootActor(), g.ID())
		if err != nil || revoked.TokenVersion() != 2 || len(f.dropped) != 1 {
			t.Fatalf("%v %+v %v", err, revoked, f.dropped)
		}
	})

	t.Run("revoking without an auth method is a 404 and changes nothing", func(t *testing.T) {
		svc, f := newService(t, secureInstance)
		g := createGateway(t, svc, "apps", "https://a.example.com")
		f.noMethod = true
		_, err := svc.RevokeAccess(t.Context(), rootActor(), g.ID())
		assertErr(t, err, 404, "MCP gateway has no auth method configured")
		if rec, _ := f.store.Get(g.ID()); rec.TokenVersion != 1 {
			t.Fatalf("changed: %+v", rec)
		}
	})
}
