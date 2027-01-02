package service

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/hsmconnector/models"
	hsmconnectortest "github.com/infisical/api/internal/domain/certificates/hsmconnector/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type fakePermission struct {
	denied      map[Action]bool
	noCertRead  bool
	noCARead    bool
	lastProject string
}

func (p *fakePermission) AssertConnectors(_ context.Context, _ *auth.Identity, projectID string, action Action) error {
	p.lastProject = projectID
	if p.denied[action] {
		return errutil.Forbidden("You are not allowed to %s on hsm-connectors", action).WithName("PermissionDenied")
	}
	return nil
}

func (p *fakePermission) AssertReadCertificates(context.Context, *auth.Identity, string) error {
	if p.noCertRead {
		return errutil.Forbidden("You are not allowed to read on certificates").WithName("PermissionDenied")
	}
	return nil
}

func (p *fakePermission) CanReadCertificateAuthorities(context.Context, *auth.Identity, string) (bool, error) {
	return !p.noCARead, nil
}

type fakePlan struct{ unlicensed bool }

func (p *fakePlan) HasHsm(context.Context, uuid.UUID) (bool, error) { return !p.unlicensed, nil }

type fakeGateways struct {
	gateways map[uuid.UUID]uuid.UUID
	pools    map[uuid.UUID]uuid.UUID
	policy   error
}

func owner(m map[uuid.UUID]uuid.UUID, id uuid.UUID) (*uuid.UUID, error) {
	if org, ok := m[id]; ok {
		return &org, nil
	}
	return nil, nil //nolint:nilnil // absent gateway
}

func (g *fakeGateways) GatewayOrg(_ context.Context, id uuid.UUID) (*uuid.UUID, error) {
	return owner(g.gateways, id)
}
func (g *fakeGateways) PoolOrg(_ context.Context, id uuid.UUID) (*uuid.UUID, error) {
	return owner(g.pools, id)
}
func (g *fakeGateways) AssertIndividualGatewayAllowed(context.Context, uuid.UUID, uuid.UUID, *uuid.UUID) error {
	return g.policy
}

type fakeHsm struct {
	result   *models.TestResult
	tests    []models.Credentials
	routes   []Route
	keys     []models.Key
	keysErr  error
	lastFind models.KeyLabel
}

func (h *fakeHsm) TestRoundTrip(_ context.Context, route Route, credentials models.Credentials) (*models.TestResult, error) {
	h.tests = append(h.tests, credentials)
	h.routes = append(h.routes, route)
	if h.result != nil {
		return h.result, nil
	}
	return &models.TestResult{OK: true, Members: []models.TestMember{{GatewayID: uuid.New(), OK: true}}}, nil
}

func (h *fakeHsm) FindKeys(_ context.Context, _ Route, _ models.Credentials, label models.KeyLabel) ([]models.Key, error) {
	h.lastFind = label
	return h.keys, h.keysErr
}

// fakeVault "encrypts" by prefixing the project ID, so a test can see which project's key sealed a value.
type fakeVault struct{}

func (fakeVault) Seal(_ context.Context, projectID string, plaintext []byte) ([]byte, error) {
	return append([]byte(projectID+"|"), plaintext...), nil
}

func (fakeVault) Open(_ context.Context, projectID string, sealed []byte) ([]byte, error) {
	prefix := projectID + "|"
	if len(sealed) < len(prefix) || string(sealed[:len(prefix)]) != prefix {
		return nil, errors.New("sealed for another project")
	}
	return sealed[len(prefix):], nil
}

type harness struct {
	svc        *Service
	store      *hsmconnectortest.FakeStore
	permission *fakePermission
	plan       *fakePlan
	gateways   *fakeGateways
	hsm        *fakeHsm
	actor      *auth.Identity
	project    string
	gateway    uuid.UUID
	pool       uuid.UUID
}

func newHarness(t *testing.T) *harness {
	t.Helper()
	org := uuid.New()
	h := &harness{
		store: hsmconnectortest.NewFakeStore(), permission: &fakePermission{denied: map[Action]bool{}}, plan: &fakePlan{},
		hsm: &fakeHsm{}, actor: &auth.Identity{ActorID: uuid.New(), OrgID: org}, project: uuid.NewString(),
		gateway: uuid.New(), pool: uuid.New(),
	}
	h.gateways = &fakeGateways{gateways: map[uuid.UUID]uuid.UUID{h.gateway: org}, pools: map[uuid.UUID]uuid.UUID{h.pool: org}}
	h.svc = New(t.Context(), slog.New(slog.NewTextHandler(io.Discard, nil)), &Deps{
		Store: h.store, Tx: pgtx.NewInMemoryRunner(Stores{Connectors: h.store}, h.store.Snapshot),
		Permission: h.permission, Plan: h.plan, Gateways: h.gateways, Hsm: h.hsm, Credentials: fakeVault{},
	})
	return h
}

func (h *harness) createInput(name string) CreateInput {
	return CreateInput{ProjectID: h.project, Name: name, GatewayID: &h.gateway, SlotLabel: "slot-a", Pin: "1234"}
}

func (h *harness) mustCreate(t *testing.T, name string) *View {
	t.Helper()
	v, err := h.svc.Create(t.Context(), h.actor, h.createInput(name))
	if err != nil {
		t.Fatal(err)
	}
	return v
}

func (h *harness) count(t *testing.T) int {
	t.Helper()
	listed, err := h.store.ListByProject(t.Context(), h.project)
	if err != nil {
		t.Fatal(err)
	}
	return len(listed)
}

func wantErr(t *testing.T, err error, status int, message string) {
	t.Helper()
	var e *errutil.Error
	if !errors.As(err, &e) {
		t.Fatalf("want %d %q, got %v", status, message, err)
	}
	if e.Status != status || e.Message != message {
		t.Fatalf("want %d %q, got %d %q", status, message, e.Status, e.Message)
	}
}

func TestCreate(t *testing.T) {
	h := newHarness(t)
	v := h.mustCreate(t, "hsm-1")
	if v.SlotLabel != "slot-a" || v.KeyNamePrefix != nil || v.Connector.Name() != "hsm-1" || *v.Connector.GatewayID() != h.gateway {
		t.Fatalf("unexpected view: %+v", v)
	}
	if len(h.hsm.tests) != 1 || h.hsm.tests[0].Pin != "1234" {
		t.Fatalf("create must test the HSM once with the new credentials: %+v", h.hsm.tests)
	}
	got, err := h.svc.Get(t.Context(), h.actor, v.Connector.ID())
	if err != nil || got.SlotLabel != "slot-a" {
		t.Fatalf("Get: %+v %v", got, err)
	}
	listed, err := h.svc.List(t.Context(), h.actor, h.project)
	if err != nil || len(listed) != 1 || listed[0].SlotLabel != "slot-a" {
		t.Fatalf("List: %+v %v", listed, err)
	}
}

func TestCreateRejections(t *testing.T) {
	foreignGateway, foreignPool := uuid.New(), uuid.New()
	cases := []struct {
		name    string
		arrange func(h *harness, in *CreateInput)
		status  int
		message string
	}{
		{"plan without HSM", func(h *harness, _ *CreateInput) { h.plan.unlicensed = true; h.permission.denied[ActionCreate] = true },
			400, "Your plan does not include HSM support. Please upgrade to use HSM Connectors."},
		{"no permission", func(h *harness, _ *CreateInput) { h.permission.denied[ActionCreate] = true },
			403, "You are not allowed to create-hsm-connectors on hsm-connectors"},
		{"gateway and pool", func(h *harness, in *CreateInput) { in.GatewayPoolID = &h.pool },
			400, "Exactly one of gatewayId or gatewayPoolId must be set."},
		{"neither gateway nor pool", func(_ *harness, in *CreateInput) { in.GatewayID = nil },
			400, "Exactly one of gatewayId or gatewayPoolId must be set."},
		{"gateway of another org", func(h *harness, in *CreateInput) {
			h.gateways.gateways[foreignGateway] = uuid.New()
			in.GatewayID = &foreignGateway
		}, 404, "Gateway " + foreignGateway.String() + " not found."},
		{"unknown pool", func(_ *harness, in *CreateInput) { in.GatewayID, in.GatewayPoolID = nil, &foreignPool },
			404, "Gateway pool " + foreignPool.String() + " not found."},
		{"gateway policy", func(h *harness, _ *CreateInput) { h.gateways.policy = errutil.BadRequest("Use a gateway pool.") },
			400, "Use a gateway pool."},
		{"HSM login fails", func(h *harness, _ *CreateInput) {
			h.hsm.result = &models.TestResult{Members: []models.TestMember{
				{GatewayID: uuid.New(), OK: true},
				{GatewayID: uuid.New(), ErrorCode: "PIN_INCORRECT", ErrorMessage: "wrong PIN"},
			}}
		}, 400, "Test round trip failed (PIN_INCORRECT): wrong PIN"},
		{"HSM test fails without a failed member", func(h *harness, _ *CreateInput) { h.hsm.result = &models.TestResult{} },
			400, "Test round trip against the HSM failed."},
		{"duplicate name", func(h *harness, in *CreateInput) { in.Name = "taken" },
			400, `An HSM Connector named "taken" already exists.`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := newHarness(t)
			h.mustCreate(t, "taken")
			in := h.createInput("fresh")
			tc.arrange(h, &in)
			_, err := h.svc.Create(t.Context(), h.actor, in)
			wantErr(t, err, tc.status, tc.message)
			if n := h.count(t); n != 1 {
				t.Fatalf("rejected create left %d connectors", n)
			}
		})
	}
}

func TestLookupOrder(t *testing.T) {
	h := newHarness(t)
	missing := uuid.New()
	h.permission.denied[ActionRead] = true

	_, err := h.svc.Get(t.Context(), h.actor, missing)
	wantErr(t, err, 404, "HSM Connector "+missing.String()+" not found.")

	v := h.mustCreate(t, "hsm-1")
	_, err = h.svc.Get(t.Context(), h.actor, v.Connector.ID())
	wantErr(t, err, 403, "You are not allowed to read-hsm-connectors on hsm-connectors")
	_, err = h.svc.List(t.Context(), h.actor, h.project)
	wantErr(t, err, 403, "You are not allowed to read-hsm-connectors on hsm-connectors")
}

func TestUpdate(t *testing.T) {
	h := newHarness(t)
	created := h.mustCreate(t, "hsm-1")
	id := created.Connector.ID()

	t.Run("name and description alone do not contact the HSM", func(t *testing.T) {
		before := len(h.hsm.tests)
		name, description := "renamed", "primary"
		v, err := h.svc.Update(t.Context(), h.actor, UpdateInput{ID: id, Name: &name, Description: &description})
		if err != nil {
			t.Fatal(err)
		}
		rec := v.Connector.Record()
		if rec.Name != "renamed" || *rec.Description != "primary" || v.SlotLabel != "slot-a" || len(h.hsm.tests) != before {
			t.Fatalf("unexpected update: %+v, tests %d", rec, len(h.hsm.tests)-before)
		}
	})

	t.Run("a credentials patch keeps the other fields and re-tests", func(t *testing.T) {
		before := len(h.hsm.tests)
		slot := "slot-b"
		v, err := h.svc.Update(t.Context(), h.actor, UpdateInput{ID: id, Credentials: &models.CredentialsPatch{SlotLabel: &slot}})
		if err != nil {
			t.Fatal(err)
		}
		if v.SlotLabel != "slot-b" || len(h.hsm.tests) != before+1 || h.hsm.tests[before].Pin != "1234" {
			t.Fatalf("unexpected update: %+v %+v", v, h.hsm.tests)
		}
		if got, _ := h.svc.Get(t.Context(), h.actor, id); got.SlotLabel != "slot-b" {
			t.Fatalf("patch was not stored: %+v", got)
		}
	})

	t.Run("moving to a pool needs the PIN again", func(t *testing.T) {
		_, err := h.svc.Update(t.Context(), h.actor, UpdateInput{ID: id, GatewayPoolID: &h.pool})
		wantErr(t, err, 400, "PIN must be re-supplied when changing the Gateway or Gateway Pool of an HSM Connector. Include the new pin in the request body.")
		if got, _ := h.svc.Get(t.Context(), h.actor, id); got.Connector.GatewayID() == nil {
			t.Fatal("rejected update changed the route")
		}

		pin := "5678"
		v, err := h.svc.Update(t.Context(), h.actor, UpdateInput{ID: id, GatewayPoolID: &h.pool, Credentials: &models.CredentialsPatch{Pin: &pin}})
		if err != nil {
			t.Fatal(err)
		}
		if v.Connector.GatewayID() != nil || *v.Connector.GatewayPoolID() != h.pool {
			t.Fatalf("route not moved: %+v", v.Connector.Record())
		}
		last := h.hsm.routes[len(h.hsm.routes)-1]
		if last.GatewayID != nil || *last.GatewayPoolID != h.pool || h.hsm.tests[len(h.hsm.tests)-1].Pin != "5678" {
			t.Fatalf("the new route was not tested with the new PIN: %+v", last)
		}
	})

	t.Run("naming the current route re-tests without a PIN", func(t *testing.T) {
		before := len(h.hsm.tests)
		if _, err := h.svc.Update(t.Context(), h.actor, UpdateInput{ID: id, GatewayPoolID: &h.pool}); err != nil {
			t.Fatal(err)
		}
		if len(h.hsm.tests) != before+1 {
			t.Fatal("expected one round trip")
		}
	})

	t.Run("a failing round trip stores nothing", func(t *testing.T) {
		h.hsm.result = &models.TestResult{Members: []models.TestMember{{ErrorCode: "SLOT_NOT_FOUND", ErrorMessage: "no slot"}}}
		defer func() { h.hsm.result = nil }()
		slot := "slot-c"
		_, err := h.svc.Update(t.Context(), h.actor, UpdateInput{ID: id, Credentials: &models.CredentialsPatch{SlotLabel: &slot}})
		wantErr(t, err, 400, "Test round trip failed (SLOT_NOT_FOUND): no slot")
		h.hsm.result = nil
		if got, _ := h.svc.Get(t.Context(), h.actor, id); got.SlotLabel != "slot-b" {
			t.Fatalf("rejected update changed the credentials: %+v", got)
		}
	})

	t.Run("unknown connector and missing permission", func(t *testing.T) {
		missing := uuid.New()
		_, err := h.svc.Update(t.Context(), h.actor, UpdateInput{ID: missing})
		wantErr(t, err, 404, "HSM Connector "+missing.String()+" not found.")
		h.permission.denied[ActionEdit] = true
		defer delete(h.permission.denied, ActionEdit)
		_, err = h.svc.Update(t.Context(), h.actor, UpdateInput{ID: id})
		wantErr(t, err, 403, "You are not allowed to edit-hsm-connectors on hsm-connectors")
	})
}

func TestDelete(t *testing.T) {
	t.Run("unused connector", func(t *testing.T) {
		h := newHarness(t)
		v := h.mustCreate(t, "hsm-1")
		deleted, err := h.svc.Delete(t.Context(), h.actor, v.Connector.ID())
		if err != nil || deleted.Name() != "hsm-1" || h.count(t) != 0 {
			t.Fatalf("Delete: %+v %v", deleted, err)
		}
	})

	t.Run("only soft-deleted certificates still reference it", func(t *testing.T) {
		h := newHarness(t)
		v := h.mustCreate(t, "hsm-1")
		h.store.LinkCertificate(v.Connector.ID(), "old.example.com", true)
		_, err := h.svc.Delete(t.Context(), h.actor, v.Connector.ID())
		// The count includes soft-deleted certificates, as in TS: they block the delete until they are purged.
		wantErr(t, err, 400, "HSM Connector is in use by 1 certificate(s). Open the connector to see the linked certificates panel and re-issue or retire them first.")
		if h.count(t) != 1 {
			t.Fatal("rejected delete removed the connector")
		}
	})

	t.Run("in use by a certificate authority", func(t *testing.T) {
		h := newHarness(t)
		v := h.mustCreate(t, "hsm-1")
		h.store.LinkCertificateAuthority(v.Connector.ID(), "root-ca")
		_, err := h.svc.Delete(t.Context(), h.actor, v.Connector.ID())
		wantErr(t, err, 400, "HSM Connector is in use by 1 certificate authority(ies). Delete or migrate those CAs before removing this connector.")
		if h.count(t) != 1 {
			t.Fatal("rejected delete removed the connector")
		}
	})

	t.Run("no permission", func(t *testing.T) {
		h := newHarness(t)
		v := h.mustCreate(t, "hsm-1")
		h.permission.denied[ActionDelete] = true
		_, err := h.svc.Delete(t.Context(), h.actor, v.Connector.ID())
		wantErr(t, err, 403, "You are not allowed to delete-hsm-connectors on hsm-connectors")
		if h.count(t) != 1 {
			t.Fatal("rejected delete removed the connector")
		}
	})
}

func TestListLinkedResources(t *testing.T) {
	h := newHarness(t)
	v := h.mustCreate(t, "hsm-1")
	id := v.Connector.ID()
	h.store.LinkCertificate(id, "a.example.com", false)
	h.store.LinkCertificate(id, "b.example.com", false)
	h.store.LinkCertificate(id, "gone.example.com", true)
	h.store.LinkCertificateAuthority(id, "root-ca")

	linked, err := h.svc.ListLinkedResources(t.Context(), h.actor, id, 0, 1)
	if err != nil || linked.TotalCount != 2 || len(linked.Certificates) != 1 || linked.Certificates[0].CommonName != "b.example.com" || len(linked.CertificateAuthorities) != 1 {
		t.Fatalf("unexpected linked resources: %+v %v", linked, err)
	}

	h.permission.noCARead = true
	linked, err = h.svc.ListLinkedResources(t.Context(), h.actor, id, 1, 20)
	if err != nil || len(linked.Certificates) != 1 || linked.Certificates[0].CommonName != "a.example.com" || len(linked.CertificateAuthorities) != 0 {
		t.Fatalf("certificate authorities must be hidden: %+v %v", linked, err)
	}

	h.permission.noCertRead = true
	_, err = h.svc.ListLinkedResources(t.Context(), h.actor, id, 0, 20)
	wantErr(t, err, 403, "You are not allowed to read on certificates")
}

func TestTest(t *testing.T) {
	h := newHarness(t)
	v := h.mustCreate(t, "hsm-1")
	h.hsm.result = &models.TestResult{Members: []models.TestMember{{ErrorCode: "PIN_INCORRECT", ErrorMessage: "wrong PIN"}}}

	connector, result, err := h.svc.Test(t.Context(), h.actor, v.Connector.ID())
	if err != nil || connector.Name() != "hsm-1" || result.OK || len(result.Members) != 1 {
		t.Fatalf("a failed round trip is a result, not an error: %+v %v", result, err)
	}

	h.permission.denied[ActionTest] = true
	_, _, err = h.svc.Test(t.Context(), h.actor, v.Connector.ID())
	wantErr(t, err, 403, "You are not allowed to test-hsm-connectors on hsm-connectors")
}

func TestListKeys(t *testing.T) {
	h := newHarness(t)
	v := h.mustCreate(t, "hsm-1")
	id := v.Connector.ID()
	h.hsm.keys = []models.Key{{KeyID: "01", KeyAlgorithm: "RSA_3072"}}

	keys, err := h.svc.ListKeys(t.Context(), h.actor, id, h.project, "signing")
	if err != nil || len(keys) != 1 || keys[0].KeyID != "01" || h.hsm.lastFind != "signing" {
		t.Fatalf("ListKeys: %+v %v", keys, err)
	}

	otherProject := uuid.NewString()
	_, err = h.svc.ListKeys(t.Context(), h.actor, id, otherProject, "signing")
	wantErr(t, err, 404, "HSM Connector "+id.String()+" not found.")
	if h.permission.lastProject != otherProject {
		t.Fatal("the permission is checked on the project the request names")
	}

	h.hsm.keysErr = ErrGatewayTooOld
	_, err = h.svc.ListKeys(t.Context(), h.actor, id, h.project, "signing")
	wantErr(t, err, 400, "The HSM Connector's gateway is too old to look up keys. Update the gateway to the latest version.")

	h.hsm.keysErr = ErrTooManyKeys
	_, err = h.svc.ListKeys(t.Context(), h.actor, id, h.project, "signing")
	wantErr(t, err, 400, "Too many private keys in the HSM Connector's slot have the label 'signing'. Give the keys unique labels.")

	h.permission.denied[ActionAttach] = true
	_, err = h.svc.ListKeys(t.Context(), h.actor, uuid.New(), h.project, "signing")
	wantErr(t, err, 403, "You are not allowed to attach-hsm-connectors on hsm-connectors")
}
