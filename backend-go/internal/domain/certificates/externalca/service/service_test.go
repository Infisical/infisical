package service_test

import (
	"context"
	"errors"
	"log/slog"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/externalca/models"
	"github.com/infisical/api/internal/domain/certificates/externalca/service"
	externalcatest "github.com/infisical/api/internal/domain/certificates/externalca/testing"
	appconnmodels "github.com/infisical/api/internal/domain/platform/appconnection/models"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const projectID = "11111111-1111-1111-1111-111111111111"

type fakePermission struct{ deny bool }

func (p *fakePermission) AssertCA(context.Context, *auth.Identity, string, service.ProjectAction, string) error {
	if p.deny {
		return errutil.Forbidden("denied").WithName("PermissionDenied")
	}
	return nil
}

func (p *fakePermission) ReadableCAs(context.Context, *auth.Identity, string) (func(string) bool, error) {
	if p.deny {
		return nil, errutil.Forbidden("denied").WithName("PermissionDenied")
	}
	return func(string) bool { return true }, nil
}

type fakeResources struct {
	allowed map[service.ResourceAction]bool
}

func (r *fakeResources) Allows(_ context.Context, _ *auth.Identity, _ string, _ uuid.UUID, action service.ResourceAction) (bool, error) {
	return r.allowed[action], nil
}

type fakeProjects struct{ orgs map[string]uuid.UUID }

func (p *fakeProjects) ProjectOrg(_ context.Context, id string) (*uuid.UUID, error) {
	org, ok := p.orgs[id]
	if !ok {
		return nil, nil
	}
	return &org, nil
}

type fakePlan struct {
	features map[string]any
	instance bool
}

func (p *fakePlan) ForOrg(context.Context, uuid.UUID) (*licensemodels.Plan, error) {
	return licensemodels.RestorePlan(p.features)
}
func (p *fakePlan) CountsAcrossInstance() bool { return p.instance }

type fakeInternal struct{}

func (fakeInternal) CountInternal(context.Context, *uuid.UUID) (int, error) { return 2, nil }

type fakeConnections struct {
	apps    map[uuid.UUID]appconnmodels.Provider
	denyUse bool
}

func (c *fakeConnections) FindSummary(_ context.Context, id uuid.UUID, _ pgtx.ReadFrom) (*appconnmodels.Summary, error) {
	app, ok := c.apps[id]
	if !ok {
		return nil, nil
	}
	return &appconnmodels.Summary{Record: appconnmodels.Record{ID: id, App: app}}, nil
}

func (c *fakeConnections) ConnectForProject(_ context.Context, _ *auth.Identity, id uuid.UUID, _ string, _ appconnmodels.Provider) (*appconnmodels.Revealed, error) {
	if c.denyUse {
		return nil, errutil.Forbidden("connection denied").WithName("PermissionDenied")
	}
	return &appconnmodels.Revealed{Record: appconnmodels.Record{ID: id, App: c.apps[id]}}, nil
}

func (c *fakeConnections) Reveal(_ context.Context, id uuid.UUID, _ pgtx.ReadFrom) (*appconnmodels.Revealed, error) {
	app, ok := c.apps[id]
	if !ok {
		return nil, nil
	}
	return &appconnmodels.Revealed{Record: appconnmodels.Record{ID: id, App: app}}, nil
}

type harness struct {
	svc        *service.Service
	store      *externalcatest.FakeStore
	perm       *fakePermission
	resources  *fakeResources
	plan       *fakePlan
	conns      *fakeConnections
	actor      *auth.Identity
	cloudflare uuid.UUID
	azureADCS  uuid.UUID
	deps       *service.Deps
}

func newHarness(t *testing.T) *harness {
	t.Helper()
	orgID := uuid.New()
	h := &harness{
		store:      externalcatest.NewFakeStore(),
		perm:       &fakePermission{},
		resources:  &fakeResources{allowed: map[service.ResourceAction]bool{service.ResourceActionEdit: true, service.ResourceActionDelete: true, service.ResourceActionManageDeleteProtection: true}},
		plan:       &fakePlan{features: map[string]any{"slug": "enterprise", "pkiEnterpriseCaIntegrations": true}},
		actor:      &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: orgID},
		cloudflare: uuid.New(),
		azureADCS:  uuid.New(),
	}
	h.conns = &fakeConnections{apps: map[uuid.UUID]appconnmodels.Provider{
		h.cloudflare: appconnmodels.ProviderCloudflare, h.azureADCS: appconnmodels.ProviderAzureADCS,
	}}
	h.store.OrgOf[projectID] = orgID
	h.deps = &service.Deps{
		Store:              h.store,
		Tx:                 pgtx.NewInMemoryRunner(service.Stores{CAs: h.store}, h.store.Snapshot),
		Permission:         h.perm,
		ResourcePermission: h.resources,
		Projects:           &fakeProjects{orgs: map[string]uuid.UUID{projectID: orgID}},
		Plan:               h.plan,
		InternalCAs:        fakeInternal{},
		Connections:        h.conns,
	}
	h.svc = service.New(context.Background(), slog.Default(), h.deps)
	return h
}

func (h *harness) acmeConfig() *models.ACMEConfig {
	return &models.ACMEConfig{
		DNSAppConnectionID: h.cloudflare, DNSProvider: models.DNSCloudflare, HostedZoneID: "zone",
		DirectoryURL: "https://acme.example.com/directory", AccountEmail: "a@example.com",
	}
}

func (h *harness) createACME(t *testing.T, name string) *models.CertificateAuthority {
	t.Helper()
	ca, err := h.svc.Create(context.Background(), h.actor, &service.CreateInput{
		Type: models.TypeACME, ProjectID: projectID, Name: name, Status: models.StatusActive, Configuration: service.Configuration{ACME: h.acmeConfig()},
	})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	return ca
}

func (h *harness) count(t *testing.T) int {
	t.Helper()
	n, err := h.store.CountCAs(context.Background(), nil)
	if err != nil {
		t.Fatal(err)
	}
	return n
}

func wantError(t *testing.T, err error, status int, message string) {
	t.Helper()
	var e *errutil.Error
	if !errors.As(err, &e) {
		t.Fatalf("want errutil.Error %d, got %v", status, err)
	}
	if e.Status != status || (message != "" && e.Message != message) {
		t.Fatalf("want %d %q, got %d %q", status, message, e.Status, e.Message)
	}
}

func TestCreateACMEGrantsCreatorAndHidesNothingElse(t *testing.T) {
	h := newHarness(t)
	ca := h.createACME(t, "my-acme")
	if ca.Record().EnableDirectIssuance {
		t.Fatal("external CAs are created without direct issuance")
	}
	grants := h.store.Grants()
	if len(grants) != 1 || grants[0].UserID == nil || *grants[0].UserID != h.actor.ActorID || grants[0].CAID != ca.ID() {
		t.Fatalf("creator grant: %+v", grants)
	}
	got, err := h.svc.Get(context.Background(), h.actor, models.TypeACME, ca.ID())
	if err != nil || got.Name() != "my-acme" {
		t.Fatalf("get: %v %v", got, err)
	}
}

func TestCreateRejectionsLeaveStateUnchanged(t *testing.T) {
	cases := []struct {
		name    string
		setup   func(h *harness)
		input   func(h *harness) service.CreateInput
		status  int
		message string
	}{
		{
			name:  "permission denied",
			setup: func(h *harness) { h.perm.deny = true },
			input: acmeInput, status: 403,
		},
		{
			name:  "product not on plan",
			setup: func(h *harness) { h.plan.features["certManager"] = false },
			input: acmeInput, status: 400,
			message: "Certificate Manager is not available on your current plan. Please upgrade to continue.",
		},
		{
			name:  "enterprise integrations missing",
			setup: func(h *harness) { delete(h.plan.features, "pkiEnterpriseCaIntegrations") },
			input: func(h *harness) service.CreateInput {
				return service.CreateInput{Type: models.TypeAzureADCS, ProjectID: projectID, Name: "az", Status: models.StatusActive, Configuration: service.Configuration{AzureADCS: &h.azureADCS}}
			},
			status:  400,
			message: "Failed to connect Active Directory Certificate Service due to plan restriction. Upgrade plan to connect an external certificate authority.",
		},
		{
			name:  "quota reached",
			setup: func(h *harness) { h.plan.features["maxCas"] = 1; h.createACME(&testing.T{}, "existing") },
			input: acmeInput, status: 400,
			message: "Failed to create certificate authority due to plan limit reached (1 of 1 certificate authorities). Upgrade plan to add more certificate authorities.",
		},
		{
			name: "quota reached across instance",
			setup: func(h *harness) {
				h.plan.features["maxCas"] = 1
				h.plan.instance = true
				h.createACME(&testing.T{}, "existing")
			},
			input: acmeInput, status: 400,
			message: "Failed to create certificate authority due to plan limit reached (1 of 1 certificate authorities across this instance). Upgrade plan to add more certificate authorities.",
		},
		{
			name:  "fips",
			setup: func(h *harness) { h.deps.FIPS = true },
			input: acmeInput, status: 400,
			message: "ACME is currently not supported in FIPS mode of operation.",
		},
		{
			name: "missing dns connection",
			input: func(h *harness) service.CreateInput {
				in := acmeInput(h)
				in.ACME.DNSAppConnectionID = uuid.MustParse("22222222-2222-2222-2222-222222222222")
				return in
			},
			status:  404,
			message: "App connection with ID '22222222-2222-2222-2222-222222222222' not found in this organization. Check the ID of the Cloudflare connection under App Connections in Certificate Manager and try again.",
		},
		{
			name: "dns connection of the wrong provider",
			input: func(h *harness) service.CreateInput {
				in := acmeInput(h)
				in.ACME.DNSProvider = models.DNSRoute53
				return in
			},
			status: 400,
		},
		{
			name: "private resolver",
			input: func(h *harness) service.CreateInput {
				in := acmeInput(h)
				resolver := "10.0.0.1"
				in.ACME.DNSResolver = &resolver
				return in
			},
			status:  400,
			message: "Private/internal IP addresses are not allowed as DNS resolvers",
		},
		{
			name:  "connection use denied",
			setup: func(h *harness) { h.conns.denyUse = true },
			input: acmeInput, status: 403,
		},
		{
			name: "azure connection of the wrong provider",
			input: func(h *harness) service.CreateInput {
				return service.CreateInput{Type: models.TypeAzureADCS, ProjectID: projectID, Name: "az", Status: models.StatusActive, Configuration: service.Configuration{AzureADCS: &h.cloudflare}}
			},
			status:  400,
			message: "App connection with ID '" + "%s" + "' is not an Azure ADCS connection",
		},
		{
			name:    "deferred provider",
			message: "DigiCert is not supported in this version",
			input: func(*harness) service.CreateInput {
				return service.CreateInput{Type: models.TypeDigiCert, ProjectID: projectID, Name: "dc", Status: models.StatusActive}
			},
			status: 400,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := newHarness(t)
			if tc.setup != nil {
				tc.setup(h)
			}
			before, grants := h.count(t), len(h.store.Grants())
			in := tc.input(h)
			_, err := h.svc.Create(context.Background(), h.actor, &in)
			message := tc.message
			if tc.name == "azure connection of the wrong provider" {
				message = "App connection with ID '" + h.cloudflare.String() + "' is not an Azure ADCS connection"
			}
			wantError(t, err, tc.status, message)
			if h.count(t) != before || len(h.store.Grants()) != grants {
				t.Fatal("rejected create changed state")
			}
		})
	}
}

func acmeInput(h *harness) service.CreateInput {
	return service.CreateInput{Type: models.TypeACME, ProjectID: projectID, Name: "new-acme", Status: models.StatusActive, Configuration: service.Configuration{ACME: h.acmeConfig()}}
}

func TestCreateDuplicateName(t *testing.T) {
	h := newHarness(t)
	h.createACME(t, "dup")
	_, err := h.svc.Create(context.Background(), h.actor, &service.CreateInput{
		Type: models.TypeACME, ProjectID: projectID, Name: "dup", Status: models.StatusActive, Configuration: service.Configuration{ACME: h.acmeConfig()},
	})
	wantError(t, err, 400, "A certificate authority named 'dup' already exists in this organization. Choose a different name.")
	if h.count(t) != 1 || len(h.store.Grants()) != 1 {
		t.Fatal("duplicate create changed state")
	}
}

func TestGetHidesOtherOrgsAndChecksType(t *testing.T) {
	h := newHarness(t)
	ca := h.createACME(t, "mine")

	other := *h.actor
	other.OrgID = uuid.New()
	_, err := h.svc.Get(context.Background(), &other, models.TypeACME, ca.ID())
	wantError(t, err, 404, "")

	_, err = h.svc.Get(context.Background(), h.actor, models.TypeAzureADCS, ca.ID())
	wantError(t, err, 404, "Certificate authority with ID '"+ca.ID().String()+"' is not a certificate authority of type 'azure-ad-cs'. List your organization's certificate authorities with GET /api/v1/cert-manager/ca to find the right ID.")
}

func TestUpdateKeepsEABHMACKeyUnlessCleared(t *testing.T) {
	h := newHarness(t)
	cfg := h.acmeConfig()
	secret := "c2VjcmV0"
	cfg.EABHMACKey = &secret
	ca, err := h.svc.Create(context.Background(), h.actor, &service.CreateInput{
		Type: models.TypeACME, ProjectID: projectID, Name: "eab", Status: models.StatusActive, Configuration: service.Configuration{ACME: cfg},
	})
	if err != nil {
		t.Fatal(err)
	}

	unchanged := models.UnchangedCredential
	update := h.acmeConfig()
	update.EABHMACKey = &unchanged
	updated, err := h.svc.Update(context.Background(), h.actor, &service.UpdateInput{ID: ca.ID(), Type: models.TypeACME, Configuration: service.Configuration{ACME: update}})
	if err != nil {
		t.Fatal(err)
	}
	if got := updated.ACMEConfiguration().EABHMACKey; got == nil || *got != secret {
		t.Fatalf("sentinel must keep the stored key, got %v", got)
	}

	empty := ""
	update.EABHMACKey = &empty
	updated, err = h.svc.Update(context.Background(), h.actor, &service.UpdateInput{ID: ca.ID(), Type: models.TypeACME, Configuration: service.Configuration{ACME: update}})
	if err != nil {
		t.Fatal(err)
	}
	if got := updated.ACMEConfiguration().EABHMACKey; got != nil {
		t.Fatalf("empty key must clear it, got %q", *got)
	}
}

func TestUpdateRejectionsLeaveStateUnchanged(t *testing.T) {
	h := newHarness(t)
	ca := h.createACME(t, "keep")
	protect := true

	h.resources.allowed[service.ResourceActionManageDeleteProtection] = false
	_, err := h.svc.Update(context.Background(), h.actor, &service.UpdateInput{ID: ca.ID(), Type: models.TypeACME, Changes: models.Changes{HasDeleteProtection: &protect}})
	wantError(t, err, 403, "You need Admin access on certificate authority 'keep' to change its delete protection. An Admin of this certificate authority can grant it under Manage Access, and a Product Admin can use Get admin access to become one.")

	h.resources.allowed[service.ResourceActionEdit] = false
	name := "renamed"
	_, err = h.svc.Update(context.Background(), h.actor, &service.UpdateInput{ID: ca.ID(), Type: models.TypeACME, Changes: models.Changes{Name: &name}})
	wantError(t, err, 403, "You need Operator or Admin access on certificate authority 'keep' to change it. An Admin of this certificate authority can grant it under Manage Access, and a Product Admin can use Get admin access to become one.")

	stored, _ := h.store.FindByID(context.Background(), ca.ID(), true)
	if stored.Name() != "keep" || stored.HasDeleteProtection() {
		t.Fatal("rejected update changed state")
	}
}

func TestDelete(t *testing.T) {
	h := newHarness(t)
	ca := h.createACME(t, "gone")
	deleted, err := h.svc.Delete(context.Background(), h.actor, models.TypeACME, ca.ID())
	if err != nil || deleted.ID() != ca.ID() {
		t.Fatalf("delete: %v", err)
	}
	if h.count(t) != 0 || len(h.store.Grants()) != 0 {
		t.Fatal("delete must remove the CA and its grants")
	}
}

func TestDeleteRejectionsLeaveStateUnchanged(t *testing.T) {
	cases := []struct {
		name    string
		setup   func(h *harness, ca *models.CertificateAuthority)
		typ     models.Type
		status  int
		message string
	}{
		{
			name: "resource permission",
			setup: func(h *harness, _ *models.CertificateAuthority) {
				h.resources.allowed[service.ResourceActionDelete] = false
			},
			typ: models.TypeACME, status: 403,
			message: "You need Admin access on certificate authority 'ca' to delete it. An Admin of this certificate authority can grant it under Manage Access, and a Product Admin can use Get admin access to become one.",
		},
		{
			name: "type mismatch", typ: models.TypeAzureADCS, status: 400,
			message: "External certificate authority cannot be deleted",
		},
		{
			name: "delete protection",
			setup: func(h *harness, ca *models.CertificateAuthority) {
				on := true
				if _, err := h.svc.Update(context.Background(), h.actor, &service.UpdateInput{ID: ca.ID(), Type: models.TypeACME, Changes: models.Changes{HasDeleteProtection: &on}}); err != nil {
					panic(err)
				}
			},
			typ: models.TypeACME, status: 400,
			message: `Certificate authority "ca" has delete protection enabled. Turn off delete protection on the certificate authority before deleting it.`,
		},
		{
			name:  "in use by profiles",
			setup: func(h *harness, ca *models.CertificateAuthority) { h.store.Profiles[ca.ID()] = []string{"web", "api"} },
			typ:   models.TypeACME, status: 400,
			message: "Cannot delete CA 'ca' as it is currently in use by the following certificate profiles: web, api. Please remove this CA from these profiles before deleting it.",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := newHarness(t)
			ca := h.createACME(t, "ca")
			if tc.setup != nil {
				tc.setup(h, ca)
			}
			_, err := h.svc.Delete(context.Background(), h.actor, tc.typ, ca.ID())
			wantError(t, err, tc.status, tc.message)
			if h.count(t) != 1 || len(h.store.Grants()) != 1 {
				t.Fatal("rejected delete changed state")
			}
		})
	}
}

func TestQuotas(t *testing.T) {
	h := newHarness(t)
	h.plan.features["maxCas"] = 5
	h.createACME(t, "one")
	all, internal, err := h.svc.Quotas(context.Background(), h.actor, projectID)
	if err != nil {
		t.Fatal(err)
	}
	if all.Used != 1 || all.Limit == nil || *all.Limit != 5 || internal.Used != 2 || internal.Limit != nil {
		t.Fatalf("quotas: %+v %+v", all, internal)
	}
	_, _, err = h.svc.Quotas(context.Background(), h.actor, "33333333-3333-3333-3333-333333333333")
	wantError(t, err, 404, "Project with ID '33333333-3333-3333-3333-333333333333' not found")
}
