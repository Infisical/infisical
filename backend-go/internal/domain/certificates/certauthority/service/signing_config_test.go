package service_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certauthority/models"
	"github.com/infisical/api/internal/domain/certificates/certauthority/service"
	certauthoritytest "github.com/infisical/api/internal/domain/certificates/certauthority/testing"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type connectionCheck struct {
	Type         models.SigningConfigType
	ConnectionID uuid.UUID
	ProjectID    string
}

type fakeConnections struct {
	checks []connectionCheck
	refuse bool
}

func (f *fakeConnections) AssertUsable(_ context.Context, _ *auth.Identity, t models.SigningConfigType, connectionID uuid.UUID, projectID string) error {
	f.checks = append(f.checks, connectionCheck{t, connectionID, projectID})
	if f.refuse {
		return errutil.Forbidden("no connect")
	}
	return nil
}

type signingFixture struct {
	svc         *service.Service
	st          *certauthoritytest.FakeStore
	deps        *fakeDeps
	connections *fakeConnections
	root        *models.CA
	sub         *models.CA
}

// newSigningFixture has an active root and an active intermediate it signed, on a plan with CA integrations.
func newSigningFixture(t *testing.T) *signingFixture {
	t.Helper()
	_, st, deps := newService(t)
	connections := &fakeConnections{}
	svc := service.New(t.Context(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Store: st, Tx: pgtx.NewInMemoryRunner(service.Stores{CAs: st}, st.Snapshot), Access: deps, Permission: projectPermission{deps},
		Projects: deps, Licenses: deps, Keys: deps, Profiles: deps, Templates: deps, Revocations: deps, CrlLock: deps, CrlEvents: deps,
		SigningConnections: connections, Now: func() time.Time { return now },
	})
	deps.plan.features[licensemodels.FeaturePkiEnterpriseCaIntegrations] = true
	root, err := svc.CreateInternal(t.Context(), actor, rootInput("root"))
	if err != nil {
		t.Fatal(err)
	}
	in := rootInput("intermediate")
	in.Type, in.NotAfter = models.InternalIntermediate, nil
	sub, err := svc.CreateInternal(t.Context(), actor, in)
	if err != nil {
		t.Fatal(err)
	}
	gen, err := svc.GenerateIntermediateCert(t.Context(), actor, sub.ID(), root.ID(), service.GenerateCertInput{NotBefore: now, NotAfter: now.AddDate(1, 0, 0), MaxPathLength: 0})
	if err != nil {
		t.Fatal(err)
	}
	return &signingFixture{svc: svc, st: st, deps: deps, connections: connections, root: root, sub: gen.CA}
}

func (f *signingFixture) config(t *testing.T) *models.SigningConfig {
	t.Helper()
	cfg, err := f.st.FindSigningConfig(t.Context(), pgtx.Primary, f.sub.Internal().ID)
	if err != nil {
		t.Fatal(err)
	}
	return cfg
}

func strPtr(s string) *string { return &s }

var externalTypes = []models.SigningConfigType{models.SigningVenafi, models.SigningAzureADCS, models.SigningADCS}

func destinationFor(t models.SigningConfigType) *models.Destination {
	switch t {
	case models.SigningVenafi:
		return &models.Destination{ApplicationID: strPtr("6f1c7a52-6c55-4a9f-9a57-0d3c1a3f8f11"), IssuingTemplateID: strPtr("0b7e2c1d-9f3a-4c2e-8d1b-5a6f7e8d9c00")}
	case models.SigningAzureADCS:
		return &models.Destination{Template: strPtr("SubCA")}
	case models.SigningADCS:
		return &models.Destination{Template: strPtr("SubCA"), CaName: strPtr("corp-ca")}
	case models.SigningInternal, models.SigningManual:
	}
	return nil
}

func externalInput(t models.SigningConfigType, connectionID uuid.UUID) service.CreateSigningConfigInput {
	return service.CreateSigningConfigInput{Type: t, AppConnectionID: &connectionID, Destination: destinationFor(t)}
}

func TestCreateSigningConfig_CAInAnotherOrgAnswersLikeAMissingCA(t *testing.T) {
	f := newSigningFixture(t)
	other, err := f.st.Create(t.Context(), certauthoritytest.NewInternalCA(t, "other-project", "foreign"))
	if err != nil {
		t.Fatal(err)
	}
	f.deps.deniedResource[service.ActionEdit] = true
	_, err = f.svc.CreateSigningConfig(t.Context(), actor, other.ID(), externalInput(models.SigningVenafi, uuid.New()))
	if status(err) != 404 || !strings.HasPrefix(message(err), "Certificate authority with ID '"+other.ID().String()+"' not found.") {
		t.Fatalf("err = %v", err)
	}
	if cfg, _ := f.st.FindSigningConfig(t.Context(), pgtx.Primary, other.Internal().ID); cfg != nil {
		t.Fatal("config written for a foreign CA")
	}
}

func TestCreateSigningConfig_ExternalChecksTheConnectionForTheCAProject(t *testing.T) {
	for _, typ := range externalTypes {
		t.Run(string(typ), func(t *testing.T) {
			f := newSigningFixture(t)
			connectionID := uuid.New()
			v, err := f.svc.CreateSigningConfig(t.Context(), actor, f.sub.ID(), externalInput(typ, connectionID))
			if err != nil {
				t.Fatal(err)
			}
			want := connectionCheck{typ, connectionID, projectID}
			if len(f.connections.checks) != 1 || f.connections.checks[0] != want {
				t.Fatalf("connection checks %+v", f.connections.checks)
			}
			if v.Config.Type() != typ || *v.Config.AppConnectionID() != connectionID || v.Config.Destination() == nil || f.config(t).Type() != typ {
				t.Fatalf("created %+v", v.Config.Record())
			}
		})
	}
}

func TestCreateSigningConfig_RefusedConnectionWritesNothing(t *testing.T) {
	for _, typ := range externalTypes {
		t.Run(string(typ), func(t *testing.T) {
			f := newSigningFixture(t)
			f.connections.refuse = true
			if _, err := f.svc.CreateSigningConfig(t.Context(), actor, f.sub.ID(), externalInput(typ, uuid.New())); status(err) != 403 {
				t.Fatalf("err = %v", err)
			}
			if cfg := f.config(t); cfg.Type() != models.SigningInternal {
				t.Fatalf("config changed to %s", cfg.Type())
			}
		})
	}
}

func TestCreateSigningConfig_ExternalNeedsTheCAIntegrationsPlan(t *testing.T) {
	for _, typ := range externalTypes {
		t.Run(string(typ), func(t *testing.T) {
			f := newSigningFixture(t)
			f.deps.plan.features[licensemodels.FeaturePkiEnterpriseCaIntegrations] = false
			_, err := f.svc.CreateSigningConfig(t.Context(), actor, f.sub.ID(), externalInput(typ, uuid.New()))
			if status(err) != 400 || !strings.Contains(message(err), "plan restriction") {
				t.Fatalf("err = %v", err)
			}
			if cfg := f.config(t); cfg.Type() != models.SigningInternal {
				t.Fatalf("config changed to %s", cfg.Type())
			}
		})
	}
}

func TestCreateSigningConfig_SwitchingBetweenProvidersSkipsThePlanCheck(t *testing.T) {
	f := newSigningFixture(t)
	if _, err := f.svc.CreateSigningConfig(t.Context(), actor, f.sub.ID(), externalInput(models.SigningVenafi, uuid.New())); err != nil {
		t.Fatal(err)
	}
	f.deps.plan.features[licensemodels.FeaturePkiEnterpriseCaIntegrations] = false
	v, err := f.svc.CreateSigningConfig(t.Context(), actor, f.sub.ID(), externalInput(models.SigningAzureADCS, uuid.New()))
	if err != nil || v.Config.Type() != models.SigningAzureADCS {
		t.Fatalf("switch: %v", err)
	}
}

func TestCreateSigningConfig_InternalAndManualNeedNoConnectionOrPlan(t *testing.T) {
	f := newSigningFixture(t)
	f.deps.plan.features[licensemodels.FeaturePkiEnterpriseCaIntegrations] = false
	connectionID := uuid.New()
	v, err := f.svc.CreateSigningConfig(t.Context(), actor, f.sub.ID(), service.CreateSigningConfigInput{
		Type: models.SigningManual, AppConnectionID: &connectionID, Destination: destinationFor(models.SigningADCS),
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(f.connections.checks) != 0 || v.Config.AppConnectionID() != nil || v.Config.Destination() != nil {
		t.Fatalf("manual config %+v, checks %+v", v.Config.Record(), f.connections.checks)
	}
	parent := f.root.ID()
	v, err = f.svc.CreateSigningConfig(t.Context(), actor, f.sub.ID(), service.CreateSigningConfigInput{Type: models.SigningInternal, ParentCaID: &parent})
	if err != nil || !v.Config.SignedByInternalParent(parent) {
		t.Fatalf("internal: %+v, %v", v, err)
	}
}

func TestCreateSigningConfig_SameTypeAgainIsRefused(t *testing.T) {
	f := newSigningFixture(t)
	before := f.config(t)
	_, err := f.svc.CreateSigningConfig(t.Context(), actor, f.sub.ID(), service.CreateSigningConfigInput{Type: models.SigningInternal})
	if status(err) != 400 || message(err) != "Signing configuration already exists for this CA. Use update instead." {
		t.Fatalf("err = %v", err)
	}
	if after := f.config(t); after.ID() != before.ID() {
		t.Fatal("refused create replaced the config")
	}
}

func TestCreateSigningConfig_RootCAIsRefused(t *testing.T) {
	f := newSigningFixture(t)
	_, err := f.svc.CreateSigningConfig(t.Context(), actor, f.root.ID(), service.CreateSigningConfigInput{Type: models.SigningManual})
	if status(err) != 400 || message(err) != "Root CAs are self-signed and do not require a signing configuration" {
		t.Fatalf("err = %v", err)
	}
	v, err := f.svc.GetSigningConfig(t.Context(), actor, f.root.ID())
	if err != nil || v.Config != nil {
		t.Fatalf("root config %+v, %v", v, err)
	}
}

func TestCreateSigningConfig_CompositeCAIsRefusedForExternalProviders(t *testing.T) {
	f := newSigningFixture(t)
	composite, err := models.NewInternal(models.NewInternalInput{ProjectID: projectID, Name: "composite", Internal: models.Internal{
		Type: models.InternalIntermediate, CommonName: "composite", DN: "CN=composite", KeyAlgorithm: "MLDSA65-ECDSA-P256-SHA512",
		CrlValidityDays: models.DefaultCrlValidityDays,
	}})
	if err != nil {
		t.Fatal(err)
	}
	ca, err := f.st.Create(t.Context(), composite)
	if err != nil {
		t.Fatal(err)
	}
	for _, typ := range externalTypes {
		_, err := f.svc.CreateSigningConfig(t.Context(), actor, ca.ID(), externalInput(typ, uuid.New()))
		if status(err) != 400 || !strings.Contains(message(err), "external CA providers can't sign composite certificates") {
			t.Fatalf("%s: %v", typ, err)
		}
	}
	if len(f.connections.checks) != 0 {
		t.Fatalf("connection checked for a refused composite CA: %+v", f.connections.checks)
	}
	if v, err := f.svc.CreateSigningConfig(t.Context(), actor, ca.ID(), service.CreateSigningConfigInput{Type: models.SigningManual}); err != nil || v.Config.Type() != models.SigningManual {
		t.Fatalf("manual on composite: %v", err)
	}
}

func TestCreateSigningConfig_WithoutEditAccessWritesNothing(t *testing.T) {
	f := newSigningFixture(t)
	f.deps.deniedResource[service.ActionEdit] = true
	if _, err := f.svc.CreateSigningConfig(t.Context(), actor, f.sub.ID(), service.CreateSigningConfigInput{Type: models.SigningManual}); status(err) != 403 {
		t.Fatalf("err = %v", err)
	}
	if f.config(t).Type() != models.SigningInternal {
		t.Fatal("config changed without edit access")
	}
}

func TestUpdateSigningConfig_ChecksOnlyANewConnection(t *testing.T) {
	for _, typ := range externalTypes {
		t.Run(string(typ), func(t *testing.T) {
			f := newSigningFixture(t)
			first := uuid.New()
			if _, err := f.svc.CreateSigningConfig(t.Context(), actor, f.sub.ID(), externalInput(typ, first)); err != nil {
				t.Fatal(err)
			}
			f.connections.checks = nil

			if _, err := f.svc.UpdateSigningConfig(t.Context(), actor, f.sub.ID(), models.SigningChange{Destination: destinationFor(typ)}); err != nil {
				t.Fatal(err)
			}
			if len(f.connections.checks) != 0 {
				t.Fatalf("checked a connection that was not sent: %+v", f.connections.checks)
			}

			f.connections.refuse = true
			second := uuid.New()
			if _, err := f.svc.UpdateSigningConfig(t.Context(), actor, f.sub.ID(), models.SigningChange{AppConnectionID: &second}); status(err) != 403 {
				t.Fatalf("refused connection: %v", err)
			}
			if got := f.config(t).AppConnectionID(); *got != first {
				t.Fatal("refused update changed the connection")
			}

			f.connections.refuse = false
			v, err := f.svc.UpdateSigningConfig(t.Context(), actor, f.sub.ID(), models.SigningChange{AppConnectionID: &second})
			if err != nil || *v.Config.AppConnectionID() != second || f.connections.checks[len(f.connections.checks)-1] != (connectionCheck{typ, second, projectID}) {
				t.Fatalf("update: %+v, %v", v, err)
			}
		})
	}
}

func TestUpdateSigningConfig_DestinationMustFitTheProvider(t *testing.T) {
	f := newSigningFixture(t)
	if _, err := f.svc.CreateSigningConfig(t.Context(), actor, f.sub.ID(), externalInput(models.SigningVenafi, uuid.New())); err != nil {
		t.Fatal(err)
	}
	_, err := f.svc.UpdateSigningConfig(t.Context(), actor, f.sub.ID(), models.SigningChange{Destination: destinationFor(models.SigningADCS)})
	var invalid *errutil.ValidationError
	if !errors.As(err, &invalid) {
		t.Fatalf("err = %v", err)
	}
	if d := f.config(t).Destination(); d.Template != nil || d.ApplicationID == nil {
		t.Fatalf("refused update changed the destination: %+v", d)
	}
}

func TestUpdateSigningConfig_WithoutConfigIsNotFound(t *testing.T) {
	f := newSigningFixture(t)
	in := rootInput("bare")
	in.Type, in.NotAfter = models.InternalIntermediate, nil
	bare, err := f.svc.CreateInternal(t.Context(), actor, in)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.UpdateSigningConfig(t.Context(), actor, bare.ID(), models.SigningChange{}); status(err) != 404 || message(err) != "No signing configuration found for this CA" {
		t.Fatalf("err = %v", err)
	}
	if _, err := f.svc.GetSigningConfig(t.Context(), actor, bare.ID()); status(err) != 404 {
		t.Fatalf("get: %v", err)
	}
}

func boolPtr(b bool) *bool { return &b }

func TestUpdateAutoRenewal_Rules(t *testing.T) {
	f := newSigningFixture(t)
	cases := []struct {
		name string
		ch   models.AutoRenewalChange
		want string
	}{
		{"days required", models.AutoRenewalChange{Enabled: boolPtr(true)}, "autoRenewalDaysBeforeExpiry must be provided when enabling auto-renewal"},
		{"over 30 days", models.AutoRenewalChange{DaysBeforeExpiry: intPtr(31)}, "autoRenewalDaysBeforeExpiry cannot exceed 30 days"},
	}
	for _, c := range cases {
		if _, err := f.svc.UpdateAutoRenewal(t.Context(), actor, f.sub.ID(), c.ch); status(err) != 400 || message(err) != c.want {
			t.Fatalf("%s: %v", c.name, err)
		}
	}

	in := rootInput("short")
	in.Type, in.NotAfter = models.InternalIntermediate, nil
	short, _ := f.svc.CreateInternal(t.Context(), actor, in)
	gen, err := f.svc.GenerateIntermediateCert(t.Context(), actor, short.ID(), f.root.ID(), service.GenerateCertInput{NotBefore: now, NotAfter: now.AddDate(0, 0, 10)})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.UpdateAutoRenewal(t.Context(), actor, gen.CA.ID(), models.AutoRenewalChange{DaysBeforeExpiry: intPtr(10)}); status(err) != 400 ||
		message(err) != "autoRenewalDaysBeforeExpiry (10) must be less than the certificate's TTL (10 days)" {
		t.Fatalf("ttl: %v", err)
	}

	pending := rootInput("pending")
	pending.Type, pending.NotAfter = models.InternalIntermediate, nil
	inactive, _ := f.svc.CreateInternal(t.Context(), actor, pending)
	if _, err := f.svc.UpdateAutoRenewal(t.Context(), actor, inactive.ID(), models.AutoRenewalChange{Enabled: boolPtr(true), DaysBeforeExpiry: intPtr(5)}); status(err) != 400 || message(err) != "CA must be active to enable auto-renewal" {
		t.Fatalf("inactive: %v", err)
	}

	if _, err := f.svc.CreateSigningConfig(t.Context(), actor, f.sub.ID(), service.CreateSigningConfigInput{Type: models.SigningManual}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.UpdateAutoRenewal(t.Context(), actor, f.sub.ID(), models.AutoRenewalChange{Enabled: boolPtr(true), DaysBeforeExpiry: intPtr(5)}); status(err) != 400 ||
		message(err) != "Auto-renewal cannot be enabled for CAs with manual signing configuration" {
		t.Fatalf("manual: %v", err)
	}
	v, err := f.svc.GetAutoRenewal(t.Context(), actor, f.sub.ID())
	if err != nil || v.AutoRenewal.Enabled() || v.AutoRenewal.DaysBeforeExpiry() != nil {
		t.Fatalf("refused updates changed the setting: %+v, %v", v, err)
	}
}

func TestUpdateAutoRenewal_EnablingClearsTheLastStatus(t *testing.T) {
	f := newSigningFixture(t)
	failed, msg := "failed", "boom"
	f.st.SetAutoRenewal(f.sub.Internal().ID, models.AutoRenewalRecord{LastStatus: &failed, LastMessage: &msg})

	f.deps.deniedResource[service.ActionEdit] = true
	if _, err := f.svc.UpdateAutoRenewal(t.Context(), actor, f.sub.ID(), models.AutoRenewalChange{Enabled: boolPtr(true), DaysBeforeExpiry: intPtr(5)}); status(err) != 403 {
		t.Fatalf("without edit: %v", err)
	}
	f.deps.deniedResource[service.ActionEdit] = false

	v, err := f.svc.UpdateAutoRenewal(t.Context(), actor, f.sub.ID(), models.AutoRenewalChange{Enabled: boolPtr(true), DaysBeforeExpiry: intPtr(5)})
	if err != nil {
		t.Fatal(err)
	}
	a := v.AutoRenewal
	if !a.Enabled() || *a.DaysBeforeExpiry() != 5 || a.LastStatus() != nil || a.LastMessage() != nil {
		t.Fatalf("auto-renewal %+v", a.Record())
	}
	v, err = f.svc.UpdateAutoRenewal(t.Context(), actor, f.sub.ID(), models.AutoRenewalChange{Enabled: boolPtr(false)})
	if err != nil || v.AutoRenewal.Enabled() || *v.AutoRenewal.DaysBeforeExpiry() != 5 {
		t.Fatalf("disable: %+v, %v", v, err)
	}
}

func TestGetAutoRenewal_ExternalCAIsNotAnInternalCA(t *testing.T) {
	f := newSigningFixture(t)
	if _, err := f.svc.GetAutoRenewal(t.Context(), actor, uuid.New()); status(err) != 404 {
		t.Fatalf("missing: %v", err)
	}
	f.deps.deniedResource[service.ActionRead] = true
	if _, err := f.svc.GetAutoRenewal(t.Context(), actor, f.sub.ID()); status(err) != 403 {
		t.Fatalf("without read: %v", err)
	}
}

func TestInstallThroughProvider_ChecksTheConfigBeforeRefusing(t *testing.T) {
	f := newSigningFixture(t)
	if _, err := f.svc.InstallThroughProvider(t.Context(), actor, f.sub.ID(), models.SigningVenafi, -1); status(err) != 400 || message(err) != "CA signing config is not configured for Venafi" {
		t.Fatalf("internal config: %v", err)
	}
	if _, err := f.svc.CreateSigningConfig(t.Context(), actor, f.sub.ID(), externalInput(models.SigningADCS, uuid.New())); err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.InstallThroughProvider(t.Context(), actor, f.sub.ID(), models.SigningADCS, 3); status(err) != 400 || !strings.HasPrefix(message(err), "Path length 3 doesn't match") {
		t.Fatalf("path length: %v", err)
	}
	pending := string(models.RenewalPending)
	f.st.SetAutoRenewal(f.sub.Internal().ID, models.AutoRenewalRecord{LastStatus: &pending})
	if _, err := f.svc.InstallThroughProvider(t.Context(), actor, f.sub.ID(), models.SigningADCS, -1); status(err) != 400 || message(err) != "A certificate installation is already in progress for this CA" {
		t.Fatalf("in flight: %v", err)
	}
	f.st.SetAutoRenewal(f.sub.Internal().ID, models.AutoRenewalRecord{})
	if _, err := f.svc.InstallThroughProvider(t.Context(), actor, f.sub.ID(), models.SigningADCS, -1); status(err) != 501 {
		t.Fatalf("install: %v", err)
	}
	if a, _ := f.st.FindAutoRenewal(t.Context(), pgtx.Primary, f.sub.Internal().ID); a.LastStatus() != nil {
		t.Fatal("unported install marked the CA pending")
	}
}
