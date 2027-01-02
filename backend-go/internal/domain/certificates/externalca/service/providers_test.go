package service_test

import (
	"context"
	"errors"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/externalca/models"
	"github.com/infisical/api/internal/domain/certificates/externalca/service"
	appconnmodels "github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/platform/errutil"
)

type fakePrivateCAs struct {
	refuse  error
	checked []string
}

func (f *fakePrivateCAs) AssertActive(_ context.Context, conn *appconnmodels.Revealed, arn, region string) error {
	f.checked = append(f.checked, conn.ID.String()+"|"+arn+"|"+region)
	return f.refuse
}

type fakePages struct {
	page string
	err  error
}

func (f fakePages) TemplatePage(context.Context, *appconnmodels.Revealed) (string, error) {
	return f.page, f.err
}

func withAWS(h *harness) (uuid.UUID, *fakePrivateCAs) {
	id := uuid.New()
	h.conns.apps[id] = appconnmodels.ProviderAWS
	pcas := &fakePrivateCAs{}
	h.deps.PrivateCAs = pcas
	return id, pcas
}

func awsPCAInput(conn uuid.UUID) *service.CreateInput {
	return &service.CreateInput{Type: models.TypeAWSPCA, ProjectID: projectID, Name: "pca", Status: models.StatusActive,
		Configuration: service.Configuration{AWSPCA: &models.AWSPCAConfig{
			AppConnectionID: conn, CertificateAuthorityARN: "arn:aws:acm-pca:us-east-1:1:certificate-authority/a", Region: "us-east-1",
		}}}
}

func TestCreateAWSPCAChecksTheCAAndStoresItsConfiguration(t *testing.T) {
	h := newHarness(t)
	conn, pcas := withAWS(h)
	ca, err := h.svc.Create(context.Background(), h.actor, awsPCAInput(conn))
	if err != nil {
		t.Fatal(err)
	}
	if len(pcas.checked) != 1 || pcas.checked[0] != conn.String()+"|arn:aws:acm-pca:us-east-1:1:certificate-authority/a|us-east-1" {
		t.Fatalf("checked %v", pcas.checked)
	}
	if ca.AppConnectionID() == nil || *ca.AppConnectionID() != conn || ca.DNSAppConnectionID() != nil {
		t.Fatalf("connections %v %v", ca.AppConnectionID(), ca.DNSAppConnectionID())
	}
	cfg := ca.Configuration()
	if cfg["certificateAuthorityArn"] != "arn:aws:acm-pca:us-east-1:1:certificate-authority/a" || cfg["region"] != "us-east-1" || len(cfg) != 2 {
		t.Fatalf("configuration %v", cfg)
	}
	if err := ca.CheckComplete(); err != nil {
		t.Fatal(err)
	}
	if len(h.store.Grants()) != 1 {
		t.Fatal("creator was not granted admin")
	}
}

func TestCreateAWSPCARejectionsLeaveStateUnchanged(t *testing.T) {
	cases := []struct {
		name    string
		arrange func(h *harness, conn uuid.UUID, pcas *fakePrivateCAs) *service.CreateInput
		status  int
		message func(conn uuid.UUID) string
	}{
		{
			name: "connection missing",
			arrange: func(_ *harness, _ uuid.UUID, _ *fakePrivateCAs) *service.CreateInput {
				return awsPCAInput(uuid.MustParse("33333333-3333-3333-3333-333333333333"))
			},
			status: 404,
			message: func(uuid.UUID) string {
				return "App connection with ID '33333333-3333-3333-3333-333333333333' not found in this organization. Check the ID of the AWS connection under App Connections in Certificate Manager and try again."
			},
		},
		{
			name: "connection of another provider",
			arrange: func(h *harness, _ uuid.UUID, _ *fakePrivateCAs) *service.CreateInput {
				return awsPCAInput(h.cloudflare)
			},
			status: 400,
		},
		{
			name: "connection use denied",
			arrange: func(h *harness, conn uuid.UUID, _ *fakePrivateCAs) *service.CreateInput {
				h.conns.denyUse = true
				return awsPCAInput(conn)
			},
			status: 403,
		},
		{
			name: "CA not active",
			arrange: func(_ *harness, conn uuid.UUID, pcas *fakePrivateCAs) *service.CreateInput {
				pcas.refuse = errutil.BadRequest("AWS Private CA 'a' is not ACTIVE (current status: DISABLED)")
				return awsPCAInput(conn)
			},
			status:  400,
			message: func(uuid.UUID) string { return "AWS Private CA 'a' is not ACTIVE (current status: DISABLED)" },
		},
		{
			name: "plan lacks enterprise integrations",
			arrange: func(h *harness, conn uuid.UUID, _ *fakePrivateCAs) *service.CreateInput {
				delete(h.plan.features, "pkiEnterpriseCaIntegrations")
				return awsPCAInput(conn)
			},
			status: 400,
			message: func(uuid.UUID) string {
				return "Failed to connect AWS Private Certificate Authority due to plan restriction. Upgrade plan to connect an external certificate authority."
			},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := newHarness(t)
			conn, pcas := withAWS(h)
			in := tc.arrange(h, conn, pcas)
			before, grants := h.count(t), len(h.store.Grants())
			_, err := h.svc.Create(context.Background(), h.actor, in)
			message := ""
			if tc.message != nil {
				message = tc.message(conn)
			}
			if tc.name == "connection of another provider" {
				message = "App connection with ID '" + h.cloudflare.String() + "' is not an AWS connection"
			}
			wantError(t, err, tc.status, message)
			if h.count(t) != before || len(h.store.Grants()) != grants {
				t.Fatal("rejected create changed state")
			}
		})
	}
}

func TestUpdateAWSPCA(t *testing.T) {
	h := newHarness(t)
	conn, pcas := withAWS(h)
	ca, err := h.svc.Create(context.Background(), h.actor, awsPCAInput(conn))
	if err != nil {
		t.Fatal(err)
	}
	other := uuid.New()
	h.conns.apps[other] = appconnmodels.ProviderAWS
	update := service.UpdateInput{ID: ca.ID(), Type: models.TypeAWSPCA, Configuration: service.Configuration{AWSPCA: &models.AWSPCAConfig{
		AppConnectionID: other, CertificateAuthorityARN: "arn:b", Region: "eu-west-1",
	}}}

	pcas.refuse = errutil.BadRequest("refused")
	if _, err := h.svc.Update(context.Background(), h.actor, &update); err == nil {
		t.Fatal("update of an inactive CA succeeded")
	}
	stored, _ := h.store.FindByID(context.Background(), ca.ID(), false)
	if *stored.AppConnectionID() != conn || stored.Configuration()["region"] != "us-east-1" {
		t.Fatal("rejected update changed state")
	}

	pcas.refuse = nil
	updated, err := h.svc.Update(context.Background(), h.actor, &update)
	if err != nil {
		t.Fatal(err)
	}
	if *updated.AppConnectionID() != other || updated.Configuration()["certificateAuthorityArn"] != "arn:b" || updated.Configuration()["region"] != "eu-west-1" {
		t.Fatalf("not reconfigured: %v %v", updated.AppConnectionID(), updated.Configuration())
	}

	name := "renamed"
	checks := len(pcas.checked)
	if _, err := h.svc.Update(context.Background(), h.actor, &service.UpdateInput{ID: ca.ID(), Type: models.TypeAWSPCA, Changes: models.Changes{Name: &name}}); err != nil {
		t.Fatal(err)
	}
	if len(pcas.checked) != checks {
		t.Fatal("a rename without configuration called AWS")
	}
}

func (h *harness) createAzure(t *testing.T) *models.CertificateAuthority {
	t.Helper()
	ca, err := h.svc.Create(context.Background(), h.actor, &service.CreateInput{Type: models.TypeAzureADCS, ProjectID: projectID,
		Name: "az", Status: models.StatusActive, Configuration: service.Configuration{AzureADCS: &h.azureADCS}})
	if err != nil {
		t.Fatal(err)
	}
	return ca
}

func TestAzureADCSTemplates(t *testing.T) {
	h := newHarness(t)
	ca := h.createAzure(t)

	h.deps.EnrollmentPages = fakePages{page: `<option value="E;WebServer;1;1">Web Server</option>`}
	_, templates, err := h.svc.Templates(context.Background(), h.actor, models.TypeAzureADCS, ca.ID())
	if err != nil {
		t.Fatal(err)
	}
	if len(templates) != 1 || templates[0] != (models.Template{ID: "WebServer", Name: "Web Server", Description: "Certificate template: Web Server"}) {
		t.Fatalf("templates %v", templates)
	}

	h.deps.EnrollmentPages = fakePages{err: errors.New("connection refused")}
	_, templates, err = h.svc.Templates(context.Background(), h.actor, models.TypeAzureADCS, ca.ID())
	if err != nil {
		t.Fatal(err)
	}
	if len(templates) != 2 || templates[0].ID != "User" || templates[1].ID != "WebServer" {
		t.Fatalf("fallback %v", templates)
	}

	delete(h.conns.apps, h.azureADCS)
	_, _, err = h.svc.Templates(context.Background(), h.actor, models.TypeAzureADCS, ca.ID())
	wantError(t, err, 404, "App connection with ID '"+h.azureADCS.String()+"' not found")
}

func TestTemplatesChecksReadAndType(t *testing.T) {
	h := newHarness(t)
	ca := h.createAzure(t)
	h.deps.EnrollmentPages = fakePages{}

	_, _, err := h.svc.Templates(context.Background(), h.actor, models.TypeADCS, ca.ID())
	wantError(t, err, 404, "")

	h.perm.deny = true
	_, _, err = h.svc.Templates(context.Background(), h.actor, models.TypeAzureADCS, ca.ID())
	wantError(t, err, 403, "")
}
