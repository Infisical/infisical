package service

import (
	"context"
	"reflect"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/gateway/models"
	gatewaytest "github.com/infisical/api/internal/domain/platform/gateway/testing"
	resourceauthmodels "github.com/infisical/api/internal/domain/platform/resourceauth/models"
	resourceauth "github.com/infisical/api/internal/domain/platform/resourceauth/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type fakeGatewayUsage struct {
	resources      *models.ConnectedResources
	appConnections []models.ConnectedAppConnection
	iacProjects    []models.ConnectedIacProject
	counts         map[string]int
	countCalls     int
}

func (u *fakeGatewayUsage) ListForGateway(context.Context, string) (*models.ConnectedResources, error) {
	if u.resources == nil {
		return &models.ConnectedResources{}, nil
	}
	return u.resources, nil
}

func (u *fakeGatewayUsage) ListAppConnectionsForGateway(context.Context, string) ([]models.ConnectedAppConnection, error) {
	return u.appConnections, nil
}

func (u *fakeGatewayUsage) ListIacProjectsForGateway(context.Context, string) ([]models.ConnectedIacProject, error) {
	return u.iacProjects, nil
}

func (u *fakeGatewayUsage) CountForGateways(context.Context, []string) (map[string]int, error) {
	u.countCalls++
	return u.counts, nil
}

type fakeAuthMethods struct{ method *AuthMethod }

func (a fakeAuthMethods) Find(context.Context, *models.Gateway, pgtx.ReadFrom) (*AuthMethod, error) {
	return a.method, nil
}

type fakeLoad struct{ reported map[string]int }

func (l *fakeLoad) RecordReportedLoad(_ context.Context, gatewayID string, activeChannels int) error {
	l.reported[gatewayID] = activeChannels
	return nil
}

type gatewayHarness struct {
	fake       *gatewaytest.Fake
	orgID      string
	otherOrgID string
	usage      *fakeGatewayUsage
	load       *fakeLoad
	deps       *GatewayDeps
	svc        *GatewayService
	calls      []string
	binder     fakeGatewayBinder
}

// fakeGatewayBinder records the auth methods bound to new gateways.
type fakeGatewayBinder struct {
	bound []resourceauthmodels.ResourceRef
	err   error
}

func (b *fakeGatewayBinder) Bind(_ context.Context, resource resourceauthmodels.ResourceRef, _ *resourceauth.BindInput) error {
	if b.err != nil {
		return b.err
	}
	b.bound = append(b.bound, resource)
	return nil
}

func newGatewayHarness(t *testing.T) *gatewayHarness {
	t.Helper()
	fake := gatewaytest.NewFake()
	h := &gatewayHarness{
		fake: fake, orgID: fake.AddOrg("acme", ""), otherOrgID: fake.AddOrg("other", ""),
		usage: &fakeGatewayUsage{}, load: &fakeLoad{reported: map[string]int{}},
	}
	stores := GatewayStores{Gateways: fake.Gateways(), Locks: gatewaytest.NoLocks{}}
	h.deps = &GatewayDeps{
		Tx:          pgtx.NewInMemoryRunner(stores, fake.Snapshot),
		License:     fakeLicense{},
		AuthBinder:  func(*pgtx.Tx) GatewayAuthBinder { return &h.binder },
		Gateways:    fake.Gateways(),
		Usage:       h.usage,
		Permission:  fakePermission{calls: &h.calls},
		Reviewers:   fakeReviewers{},
		AuthMethods: fakeAuthMethods{method: &AuthMethod{View: "token", CanRevoke: true}},
		Load:        h.load,
		Kubernetes:  &fakeKubernetesSetup{},
		Review:      &fakeReview{},
		Attach:      &fakeAttach{},
	}
	h.svc = NewGatewayService(t.Context(), testLogger(), h.deps)
	return h
}

func (h *gatewayHarness) deny(action Action) {
	h.deps.Permission = fakePermission{denied: map[Action]bool{action: true}, calls: &h.calls}
}

func (h *gatewayHarness) seed(t *testing.T, orgID, name string, identityID *string) *models.Gateway {
	t.Helper()
	gateway, err := models.NewGateway(models.NewGatewayInput{OrgID: orgID, Name: name, IdentityID: identityID}, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	saved, err := h.fake.Gateways().Insert(t.Context(), gateway)
	if err != nil {
		t.Fatal(err)
	}
	return saved
}

// state is every gateway of both orgs, for asserting a refusal changed nothing.
func (h *gatewayHarness) state(t *testing.T) []models.GatewayRecord {
	t.Helper()
	var state []models.GatewayRecord
	for _, orgID := range []string{h.orgID, h.otherOrgID} {
		gateways, err := h.fake.Gateways().ListByOrg(t.Context(), orgID)
		if err != nil {
			t.Fatal(err)
		}
		for _, gateway := range gateways {
			state = append(state, gateway.Gateway.Record())
		}
	}
	return state
}

func (h *gatewayHarness) assertUnchanged(t *testing.T, before []models.GatewayRecord) {
	t.Helper()
	if after := h.state(t); !reflect.DeepEqual(before, after) {
		t.Fatalf("state changed: before %+v, after %+v", before, after)
	}
}

func TestGatewayList(t *testing.T) {
	t.Run("lists the org's gateways with their usage counts", func(t *testing.T) {
		h := newGatewayHarness(t)
		used := h.seed(t, h.orgID, "gw-used", nil)
		idle := h.seed(t, h.orgID, "gw-idle", nil)
		h.seed(t, h.otherOrgID, "gw-other", nil)
		h.usage.counts = map[string]int{used.ID(): 3}

		items, err := h.svc.List(t.Context(), actorIn(h.orgID))
		if err != nil {
			t.Fatal(err)
		}
		counts := map[string]int{}
		for _, item := range items {
			counts[item.Gateway.ID()] = item.ConnectedResourcesCount
		}
		if want := map[string]int{used.ID(): 3, idle.ID(): 0}; !reflect.DeepEqual(counts, want) {
			t.Fatalf("counts = %v, want %v", counts, want)
		}
	})

	t.Run("an org without gateways reads no usage", func(t *testing.T) {
		h := newGatewayHarness(t)
		items, err := h.svc.List(t.Context(), actorIn(h.orgID))
		if err != nil || items == nil || len(items) != 0 || h.usage.countCalls != 0 {
			t.Fatalf("items = %v, err = %v, usage reads = %d", items, err, h.usage.countCalls)
		}
	})

	t.Run("refuses without ListGateways", func(t *testing.T) {
		h := newGatewayHarness(t)
		h.deny(ActionListGateways)
		_, err := h.svc.List(t.Context(), actorIn(h.orgID))
		assertRefused(t, err, 403, "PermissionDenied", "You are not allowed to list-gateways on gateway")
	})
}

func TestGatewayGet(t *testing.T) {
	t.Run("returns the gateway with its org name and auth method", func(t *testing.T) {
		h := newGatewayHarness(t)
		gateway := h.seed(t, h.orgID, "gw-1", nil)
		detail, err := h.svc.Get(t.Context(), actorIn(h.orgID), gateway.ID())
		if err != nil {
			t.Fatal(err)
		}
		if detail.Gateway.ID() != gateway.ID() || detail.OrgName != "acme" || detail.AuthMethod.View != "token" || !detail.AuthMethod.CanRevoke {
			t.Fatalf("detail = %+v", detail)
		}
	})

	t.Run("an unknown gateway is a 404 before the permission check", func(t *testing.T) {
		h := newGatewayHarness(t)
		h.deny(ActionListGateways)
		id := uuid.NewString()
		_, err := h.svc.Get(t.Context(), actorIn(h.orgID), id)
		assertRefused(t, err, 404, "NotFound", "Gateway "+id+" not found")
		if len(h.calls) != 0 {
			t.Fatalf("calls = %v", h.calls)
		}
	})

	t.Run("another org's gateway is a 403 without ListGateways and a 404 with it", func(t *testing.T) {
		h := newGatewayHarness(t)
		gateway := h.seed(t, h.otherOrgID, "gw-other", nil)
		_, err := h.svc.Get(t.Context(), actorIn(h.orgID), gateway.ID())
		assertRefused(t, err, 404, "NotFound", "Gateway "+gateway.ID()+" not found")

		h.deny(ActionListGateways)
		_, err = h.svc.Get(t.Context(), actorIn(h.orgID), gateway.ID())
		assertRefused(t, err, 403, "PermissionDenied", "You are not allowed to list-gateways on gateway")
	})

	t.Run("a gateway with no auth method is a 404", func(t *testing.T) {
		h := newGatewayHarness(t)
		gateway := h.seed(t, h.orgID, "gw-1", nil)
		h.deps.AuthMethods = fakeAuthMethods{}
		_, err := h.svc.Get(t.Context(), actorIn(h.orgID), gateway.ID())
		assertRefused(t, err, 404, "NotFound", "Gateway has no auth method configured")
	})
}

func TestGatewayRename(t *testing.T) {
	t.Run("renames and reports the previous name", func(t *testing.T) {
		h := newGatewayHarness(t)
		gateway := h.seed(t, h.orgID, "gw-1", nil)
		renamed, err := h.svc.Rename(t.Context(), actorIn(h.orgID), gateway.ID(), "gw-2")
		if err != nil || renamed.Gateway.Name() != "gw-2" || renamed.PreviousName != "gw-1" {
			t.Fatalf("renamed = %+v, err = %v", renamed, err)
		}
	})

	t.Run("the same name changes nothing", func(t *testing.T) {
		h := newGatewayHarness(t)
		gateway := h.seed(t, h.orgID, "gw-1", nil)
		before := h.state(t)
		renamed, err := h.svc.Rename(t.Context(), actorIn(h.orgID), gateway.ID(), "gw-1")
		if err != nil || renamed.PreviousName != "gw-1" {
			t.Fatalf("renamed = %+v, err = %v", renamed, err)
		}
		h.assertUnchanged(t, before)
	})

	t.Run("a taken name is refused and nothing changes", func(t *testing.T) {
		h := newGatewayHarness(t)
		gateway := h.seed(t, h.orgID, "gw-1", nil)
		h.seed(t, h.orgID, "gw-2", nil)
		before := h.state(t)

		err := h.svc.AssertNameAvailable(t.Context(), actorIn(h.orgID), gateway.ID(), "gw-2")
		assertRefused(t, err, 400, "BadRequest", `A gateway named "gw-2" already exists`)
		_, err = h.svc.Rename(t.Context(), actorIn(h.orgID), gateway.ID(), "gw-2")
		assertRefused(t, err, 400, "BadRequest", `A gateway named "gw-2" already exists`)
		h.assertUnchanged(t, before)
	})

	t.Run("the gateway's own name and a free name are available", func(t *testing.T) {
		h := newGatewayHarness(t)
		gateway := h.seed(t, h.orgID, "gw-1", nil)
		for _, name := range []string{"gw-1", "gw-free"} {
			if err := h.svc.AssertNameAvailable(t.Context(), actorIn(h.orgID), gateway.ID(), name); err != nil {
				t.Fatalf("%s: %v", name, err)
			}
		}
	})

	t.Run("refuses without EditGateways, after finding the gateway", func(t *testing.T) {
		h := newGatewayHarness(t)
		gateway := h.seed(t, h.orgID, "gw-1", nil)
		other := h.seed(t, h.otherOrgID, "gw-other", nil)
		h.deny(ActionEditGateways)
		before := h.state(t)

		_, err := h.svc.Rename(t.Context(), actorIn(h.orgID), gateway.ID(), "gw-2")
		assertRefused(t, err, 403, "PermissionDenied", "You are not allowed to edit-gateways on gateway")
		_, err = h.svc.Rename(t.Context(), actorIn(h.orgID), other.ID(), "gw-2")
		assertRefused(t, err, 404, "NotFound", "Gateway "+other.ID()+" not found")
		h.assertUnchanged(t, before)
	})
}

func TestGatewayDelete(t *testing.T) {
	t.Run("deletes and returns the gateway", func(t *testing.T) {
		h := newGatewayHarness(t)
		gateway := h.seed(t, h.orgID, "gw-1", nil)
		deleted, err := h.svc.Delete(t.Context(), actorIn(h.orgID), gateway.ID())
		if err != nil || deleted.Name() != "gw-1" || len(h.state(t)) != 0 {
			t.Fatalf("deleted = %+v, err = %v, left = %v", deleted, err, h.state(t))
		}
	})

	refusals := []struct {
		name    string
		arrange func(h *gatewayHarness, dependent *models.Gateway)
		status  int
		errName string
		message string
	}{
		{
			"without DeleteGateways", func(h *gatewayHarness, _ *models.Gateway) { h.deny(ActionDeleteGateways) },
			403, "PermissionDenied", "You are not allowed to delete-gateways on gateway",
		},
		{
			"while it reviews Kubernetes tokens for another gateway",
			func(h *gatewayHarness, dependent *models.Gateway) {
				h.deps.Reviewers = fakeReviewers{throughGateway: []KubernetesReviewer{
					{IsGateway: true, ID: dependent.ID()}, {IsGateway: true, ID: uuid.NewString()}, {ID: uuid.NewString(), Label: "Relay"},
				}}
			},
			400, "BadRequest", "Gateway 'gw-1' reviews Kubernetes tokens for 'gw-dependent'. Point those gateways at a different reviewer before deleting this one.",
		},
		{
			"while app connections use it",
			func(h *gatewayHarness, _ *models.Gateway) {
				h.usage.appConnections = []models.ConnectedAppConnection{{Name: "pg"}, {Name: "mysql"}}
			},
			400, "BadRequest", "Gateway 'gw-1' is used by app connection(s) 'pg', 'mysql'. Remove the gateway from those connections, or select a different gateway on them, before deleting it.",
		},
		{
			"while Infrastructure Management projects run on it",
			func(h *gatewayHarness, _ *models.Gateway) {
				h.usage.iacProjects = []models.ConnectedIacProject{{Name: "infra"}}
			},
			400, "BadRequest", "Gateway 'gw-1' runs infrastructure for project(s) 'infra'. Choose a different gateway or pool in those projects' Infrastructure Management settings before deleting it.",
		},
		{
			"while a resource with a foreign key still uses it",
			func(h *gatewayHarness, _ *models.Gateway) {},
			400, "BadRequest", "",
		},
	}
	for _, tc := range refusals {
		t.Run("refuses "+tc.name+" and deletes nothing", func(t *testing.T) {
			h := newGatewayHarness(t)
			gateway := h.seed(t, h.orgID, "gw-1", nil)
			dependent := h.seed(t, h.orgID, "gw-dependent", nil)
			tc.arrange(h, dependent)
			if tc.message == "" {
				h.fake.MarkInUse(gateway.ID())
			}
			before := h.state(t)

			_, err := h.svc.Delete(t.Context(), actorIn(h.orgID), gateway.ID())

			if tc.message == "" {
				if err == nil {
					t.Fatal("want a refusal")
				}
			} else {
				assertRefused(t, err, tc.status, tc.errName, tc.message)
			}
			h.assertUnchanged(t, before)
		})
	}

	t.Run("another org's gateway is a 404 even without DeleteGateways", func(t *testing.T) {
		h := newGatewayHarness(t)
		other := h.seed(t, h.otherOrgID, "gw-other", nil)
		h.deny(ActionDeleteGateways)
		before := h.state(t)
		_, err := h.svc.Delete(t.Context(), actorIn(h.orgID), other.ID())
		assertRefused(t, err, 404, "NotFound", "Gateway "+other.ID()+" not found")
		h.assertUnchanged(t, before)
	})
}

func TestGatewayConnectedResources(t *testing.T) {
	h := newGatewayHarness(t)
	gateway := h.seed(t, h.orgID, "gw-1", nil)
	other := h.seed(t, h.otherOrgID, "gw-other", nil)
	h.usage.resources = &models.ConnectedResources{PamAccountTemplates: []models.ConnectedPamAccountTemplate{{ID: "t", Name: "n", Type: "postgres"}}}

	resources, err := h.svc.ConnectedResources(t.Context(), actorIn(h.orgID), gateway.ID())
	if err != nil || len(resources.PamAccountTemplates) != 1 {
		t.Fatalf("resources = %+v, err = %v", resources, err)
	}
	_, err = h.svc.ConnectedResources(t.Context(), actorIn(h.orgID), other.ID())
	assertRefused(t, err, 404, "NotFound", "Gateway "+other.ID()+" not found")

	h.deny(ActionListGateways)
	_, err = h.svc.ConnectedResources(t.Context(), actorIn(h.orgID), gateway.ID())
	assertRefused(t, err, 403, "PermissionDenied", "You are not allowed to list-gateways on gateway")
}

func TestGatewayReportMetrics(t *testing.T) {
	gatewayActor := func(gateway *models.Gateway, orgID string) *auth.Identity {
		return &auth.Identity{Actor: auth.ActorTypeGateway, ActorID: uuid.MustParse(gateway.ID()), OrgID: uuid.MustParse(orgID)}
	}

	t.Run("a gateway reports its own load without a permission check", func(t *testing.T) {
		h := newGatewayHarness(t)
		gateway := h.seed(t, h.orgID, "gw-1", nil)
		h.deny(ActionCreateGateways)

		reported, err := h.svc.ReportMetrics(t.Context(), gatewayActor(gateway, h.orgID), 7)
		if err != nil || reported.GatewayID != gateway.ID() || reported.ActiveChannels != 7 || h.load.reported[gateway.ID()] != 7 {
			t.Fatalf("reported = %+v, err = %v, load = %v", reported, err, h.load.reported)
		}
	})

	t.Run("a gateway token for another org records nothing", func(t *testing.T) {
		h := newGatewayHarness(t)
		gateway := h.seed(t, h.orgID, "gw-1", nil)
		_, err := h.svc.ReportMetrics(t.Context(), gatewayActor(gateway, h.otherOrgID), 7)
		assertRefused(t, err, 404, "NotFound", "Gateway with ID '"+gateway.ID()+"' not found")
		if len(h.load.reported) != 0 {
			t.Fatalf("load = %v", h.load.reported)
		}
	})

	t.Run("a legacy identity reports for the gateway it registered", func(t *testing.T) {
		h := newGatewayHarness(t)
		identityID := h.fake.AddIdentity("agent")
		gateway := h.seed(t, h.orgID, "gw-1", &identityID)
		actor := &auth.Identity{Actor: auth.ActorTypeIdentity, ActorID: uuid.MustParse(identityID), OrgID: uuid.MustParse(h.orgID)}

		reported, err := h.svc.ReportMetrics(t.Context(), actor, 2)
		if err != nil || reported.GatewayID != gateway.ID() {
			t.Fatalf("reported = %+v, err = %v", reported, err)
		}

		h.deny(ActionCreateGateways)
		h.load.reported = map[string]int{}
		_, err = h.svc.ReportMetrics(t.Context(), actor, 2)
		assertRefused(t, err, 403, "PermissionDenied", "You are not allowed to create-gateways on gateway")
		if len(h.load.reported) != 0 {
			t.Fatalf("load = %v", h.load.reported)
		}
	})

	t.Run("an identity with no gateway is a 404", func(t *testing.T) {
		h := newGatewayHarness(t)
		actor := actorIn(h.orgID)
		actor.Actor = auth.ActorTypeIdentity
		_, err := h.svc.ReportMetrics(t.Context(), actor, 2)
		assertRefused(t, err, 404, "NotFound", "Gateway with ID '"+actor.ActorID.String()+"' not found")
	})
}

// fakeKubernetesSetup refuses the preflight with preflightErr and encrypts to fixed bytes.
type fakeKubernetesSetup struct {
	preflightErr error
	preflighted  []*resourceauth.KubernetesDestinationInput
}

func (f *fakeKubernetesSetup) PreflightKubernetes(_ context.Context, _ string, config *resourceauth.KubernetesDestinationInput, _ resourceauth.KubernetesProxyResolver) error {
	f.preflighted = append(f.preflighted, config)
	return f.preflightErr
}

func (f *fakeKubernetesSetup) EncryptKubernetesSecrets(context.Context, string, *string, *string) (resourceauth.EncryptedKubernetesSecrets, error) {
	return resourceauth.EncryptedKubernetesSecrets{}, nil
}
