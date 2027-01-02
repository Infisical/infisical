package service_test

import (
	"bytes"
	"context"
	"crypto/x509"
	"encoding/pem"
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
	"github.com/infisical/api/internal/platform/x509util"
)

const projectID = "project-1"

var (
	orgID = uuid.New()
	actor = &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: orgID}
	now   = time.Date(2026, 3, 1, 12, 0, 0, 0, time.UTC)
)

type fakePlan struct {
	features map[licensemodels.PlanFeature]bool
	limits   map[licensemodels.PlanLimit]int
}

func (p *fakePlan) Has(f licensemodels.PlanFeature) bool { return p.features[f] }
func (p *fakePlan) Limit(l licensemodels.PlanLimit) *int {
	if v, ok := p.limits[l]; ok {
		return &v
	}
	return nil
}
func (p *fakePlan) Exceeds(l licensemodels.PlanLimit, used, adding int) bool {
	v, ok := p.limits[l]
	return ok && used+adding > v
}

// fakeDeps stands in for every dependency owned by another domain.
type fakeDeps struct {
	deniedResource map[service.ResourceAction]bool
	deniedProject  map[service.ProjectAction]bool
	unreadable     map[string]bool
	plan           *fakePlan
	profiles       map[uuid.UUID][]string
	revoked        []service.RevokedCertificate
	granted        []uuid.UUID
	grantsDeleted  []uuid.UUID
	crlEvents      []models.CrlTrigger
	templates      []service.CertificateTemplate
}

func (f *fakeDeps) AssertCA(_ context.Context, _ *auth.Identity, _ string, _ uuid.UUID, _ string, action service.ResourceAction) error {
	if f.deniedResource[action] {
		return errutil.Forbidden("You are not allowed to %s this certificate authority", action)
	}
	return nil
}

func (f *fakeDeps) GrantCreator(_ context.Context, _ *pgtx.Tx, _ *auth.Identity, _ string, caID uuid.UUID) error {
	f.granted = append(f.granted, caID)
	return nil
}

func (f *fakeDeps) DeleteGrants(_ context.Context, _ *pgtx.Tx, _ string, caID uuid.UUID) error {
	f.grantsDeleted = append(f.grantsDeleted, caID)
	return nil
}

type projectPermission struct{ *fakeDeps }

func (p projectPermission) AssertCA(_ context.Context, _ *auth.Identity, _ string, action service.ProjectAction, _ string) error {
	if p.deniedProject[action] {
		return errutil.Forbidden("You are not allowed to %s certificate authorities", action)
	}
	return nil
}

func (p projectPermission) ReadableCAs(context.Context, *auth.Identity, string) (func(string) bool, error) {
	if p.deniedProject[service.ProjectActionRead] {
		return nil, errutil.Forbidden("You are not allowed to read certificate authorities")
	}
	return func(name string) bool { return !p.unreadable[name] }, nil
}

func (p projectPermission) ReadableTemplates(context.Context, *auth.Identity, string) (func(string) bool, error) {
	return func(name string) bool { return !p.unreadable[name] }, nil
}

func (f *fakeDeps) ListByCA(_ context.Context, caID uuid.UUID) ([]service.CertificateTemplate, error) {
	var out []service.CertificateTemplate
	for _, t := range f.templates {
		if t.CaID == caID {
			out = append(out, t)
		}
	}
	return out, nil
}

func (f *fakeDeps) OrgOf(_ context.Context, pid string) (*uuid.UUID, error) {
	if pid != projectID {
		return nil, nil
	}
	return &orgID, nil
}

func (f *fakeDeps) IDBySlug(_ context.Context, _ uuid.UUID, slug string) (string, error) {
	if slug == "project-slug" {
		return projectID, nil
	}
	return "", nil
}

func (f *fakeDeps) Plan(context.Context, uuid.UUID) (service.Plan, error) { return f.plan, nil }
func (f *fakeDeps) InstanceWidePkiQuota() bool                            { return false }

func (f *fakeDeps) Encrypt(_ context.Context, _ string, plaintext []byte) ([]byte, error) {
	return append([]byte("enc:"), plaintext...), nil
}

func (f *fakeDeps) Decrypt(_ context.Context, _ string, ciphertext []byte) ([]byte, error) {
	if !strings.HasPrefix(string(ciphertext), "enc:") {
		return nil, errors.New("not encrypted by this key")
	}
	return ciphertext[4:], nil
}

func (f *fakeDeps) NamesUsingCA(_ context.Context, caID uuid.UUID) ([]string, error) {
	return f.profiles[caID], nil
}

func (f *fakeDeps) RevokedBy(context.Context, pgtx.ReadFrom, uuid.UUID) ([]service.RevokedCertificate, error) {
	return f.revoked, nil
}

func (f *fakeDeps) TryLock(context.Context, uuid.UUID) (func(), bool, error) {
	return func() {}, true, nil
}

func (f *fakeDeps) CrlRegenerated(_ context.Context, _ *auth.Identity, _ *models.CA, _ *models.Crl, trigger models.CrlTrigger) {
	f.crlEvents = append(f.crlEvents, trigger)
}

func newService(t *testing.T) (*service.Service, *certauthoritytest.FakeStore, *fakeDeps) {
	t.Helper()
	st := certauthoritytest.NewFakeStore()
	st.ProjectOrgs[projectID] = orgID
	deps := &fakeDeps{
		deniedResource: map[service.ResourceAction]bool{}, deniedProject: map[service.ProjectAction]bool{},
		unreadable: map[string]bool{}, profiles: map[uuid.UUID][]string{},
		plan: &fakePlan{features: map[licensemodels.PlanFeature]bool{}, limits: map[licensemodels.PlanLimit]int{}},
	}
	svc := service.New(t.Context(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Store:      st,
		Tx:         pgtx.NewInMemoryRunner(service.Stores{CAs: st}, st.Snapshot),
		Access:     deps,
		Permission: projectPermission{deps},
		Projects:   deps, Licenses: deps, Keys: deps, Profiles: deps, Templates: deps, Revocations: deps, CrlLock: deps, CrlEvents: deps,
		Now: func() time.Time { return now },
	})
	return svc, st, deps
}

func status(err error) int {
	var e *errutil.Error
	if errors.As(err, &e) {
		return e.Status
	}
	return 0
}

func message(err error) string {
	var e *errutil.Error
	if errors.As(err, &e) {
		return e.Message
	}
	return ""
}

func rootInput(name string) service.CreateInternalInput {
	notAfter := now.AddDate(10, 0, 0)
	return service.CreateInternalInput{
		ProjectID: projectID, Name: name, Type: models.InternalRoot, CommonName: "Root CA", Organization: "Acme",
		Country: "US", NotAfter: &notAfter, KeyAlgorithm: x509util.KeyECDSAP256,
	}
}

func projectCAs(t *testing.T, st *certauthoritytest.FakeStore) []*models.CA {
	t.Helper()
	cas, err := st.ListByProject(t.Context(), projectID, nil)
	if err != nil {
		t.Fatal(err)
	}
	return cas
}

func TestCreateInternal_RootGetsSelfSignedCertificateAndEmptyCrl(t *testing.T) {
	svc, st, deps := newService(t)
	ctx := t.Context()
	ca, err := svc.CreateInternal(ctx, actor, rootInput("root"))
	if err != nil {
		t.Fatal(err)
	}
	if ca.Status() != models.StatusActive || ca.Internal().SerialNumber == nil || ca.Internal().ActiveCaCertID == nil {
		t.Fatalf("root CA should be active with a certificate: %+v", ca.Internal())
	}
	if len(deps.granted) != 1 || deps.granted[0] != ca.ID() {
		t.Fatalf("creator grant: %v", deps.granted)
	}
	row, err := st.FindCert(ctx, pgtx.Primary, *ca.Internal().ActiveCaCertID)
	if err != nil || row == nil {
		t.Fatalf("cert row: %v", err)
	}
	cert, err := x509.ParseCertificate(row.EncryptedCertificate[4:])
	if err != nil {
		t.Fatal(err)
	}
	if !cert.IsCA || cert.Subject.CommonName != "Root CA" || cert.CheckSignatureFrom(cert) != nil {
		t.Fatalf("expected a self-signed CA certificate, got %+v", cert.Subject)
	}
	if cert.KeyUsage != x509.KeyUsageCertSign|x509.KeyUsageCRLSign || len(cert.SubjectKeyId) != 20 {
		t.Fatalf("key usage %v, ski %x", cert.KeyUsage, cert.SubjectKeyId)
	}
	crl, err := st.FindCrl(ctx, pgtx.Primary, ca.ID())
	if err != nil || crl == nil {
		t.Fatalf("crl: %v", err)
	}
	parsed, err := x509.ParseRevocationList(crl.EncryptedCrl[4:])
	if err != nil {
		t.Fatal(err)
	}
	if parsed.CheckSignatureFrom(cert) != nil || parsed.Number.Int64() != now.Unix() || !parsed.NextUpdate.Equal(now.AddDate(0, 0, 7)) {
		t.Fatalf("crl number %v next %v", parsed.Number, parsed.NextUpdate)
	}
}

func TestCreateInternal_IntermediateIsPendingWithGeneratedName(t *testing.T) {
	svc, _, _ := newService(t)
	in := rootInput("")
	in.Type, in.NotAfter, in.ProjectID, in.ProjectSlug, in.FriendlyName = models.InternalIntermediate, nil, "", "project-slug", "My Intermediate CA"
	ca, err := svc.CreateInternal(t.Context(), actor, in)
	if err != nil {
		t.Fatal(err)
	}
	if ca.Status() != models.StatusPendingCertificate || ca.Internal().ActiveCaCertID != nil {
		t.Fatalf("intermediate should wait for a certificate: %v", ca.Status())
	}
	if !strings.HasPrefix(ca.Name(), "my-intermediate-") || strings.ToLower(ca.Name()) != ca.Name() {
		t.Fatalf("generated name %q", ca.Name())
	}
}

func TestCreateInternal_RejectionsLeaveNoCA(t *testing.T) {
	past := now.Add(-time.Hour)
	longName := strings.Repeat("a", 250)
	cases := []struct {
		name   string
		mutate func(*service.CreateInternalInput, *fakeDeps)
		status int
		msg    string
	}{
		{"project permission", func(_ *service.CreateInternalInput, d *fakeDeps) { d.deniedProject[service.ProjectActionCreate] = true }, 403, ""},
		{"notAfter in the past", func(in *service.CreateInternalInput, _ *fakeDeps) { in.NotAfter = &past }, 400, "must be in the future"},
		{"SLH-DSA", func(in *service.CreateInternalInput, _ *fakeDeps) { in.KeyAlgorithm = "SLH-DSA-SHA2-128S" }, 400, "SLH-DSA"},
		{"post-quantum", func(in *service.CreateInternalInput, _ *fakeDeps) { in.KeyAlgorithm = "ML-DSA-65" }, 501, ""},
		{"crl distribution points need the plan", func(in *service.CreateInternalInput, _ *fakeDeps) {
			in.CrlDistributionPointUrls = []string{"https://crl.example.com/ca.crl"}
		}, 400, "plan restriction"},
		{"ocsp needs the plan", func(in *service.CreateInternalInput, _ *fakeDeps) { on := true; in.IsOcspEnabled = &on }, 400, "plan restriction"},
		{"subject too long", func(in *service.CreateInternalInput, _ *fakeDeps) { in.Organization = longName }, 400, "cannot exceed 255 characters"},
		{"CA quota", func(_ *service.CreateInternalInput, d *fakeDeps) {
			d.plan.limits[licensemodels.LimitCertificateAuthorities] = 0
		}, 400, "plan limit reached (0 of 0 certificate authorities)"},
		{"internal CA quota", func(_ *service.CreateInternalInput, d *fakeDeps) {
			d.plan.limits[licensemodels.LimitInternalCertificateAuthorities] = 0
		}, 400, "internal certificate authorities"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			svc, st, deps := newService(t)
			in := rootInput("root")
			tc.mutate(&in, deps)
			_, err := svc.CreateInternal(t.Context(), actor, in)
			if status(err) != tc.status || !strings.Contains(message(err), tc.msg) {
				t.Fatalf("got %d %q, want %d containing %q", status(err), message(err), tc.status, tc.msg)
			}
			if len(projectCAs(t, st)) != 0 || len(deps.granted) != 0 {
				t.Fatal("a rejected create must not store a CA or grant access")
			}
		})
	}
}

func TestCreateInternal_DuplicateNameKeepsTheFirstCA(t *testing.T) {
	svc, st, deps := newService(t)
	first, err := svc.CreateInternal(t.Context(), actor, rootInput("root"))
	if err != nil {
		t.Fatal(err)
	}
	_, err = svc.CreateInternal(t.Context(), actor, rootInput("root"))
	if status(err) != 400 || !strings.Contains(message(err), "already exists") {
		t.Fatalf("duplicate: %v", err)
	}
	cas := projectCAs(t, st)
	if len(cas) != 1 || cas[0].ID() != first.ID() || len(deps.granted) != 1 {
		t.Fatalf("state changed after duplicate: %d CAs, %d grants", len(cas), len(deps.granted))
	}
}

func TestFind_ForeignOrgIsNotFoundAndTypeMustMatch(t *testing.T) {
	svc, _, _ := newService(t)
	ca, err := svc.CreateInternal(t.Context(), actor, rootInput("root"))
	if err != nil {
		t.Fatal(err)
	}
	v, err := svc.Find(t.Context(), actor, models.TypeInternal, ca.ID())
	if err != nil || v.KeySource != models.KeySourceInfisical {
		t.Fatalf("find: %v", err)
	}
	stranger := &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()}
	if _, err := svc.Find(t.Context(), stranger, models.TypeInternal, ca.ID()); status(err) != 404 {
		t.Fatalf("foreign org: %v", err)
	}
	if _, err := svc.Find(t.Context(), actor, models.Type("acme"), ca.ID()); status(err) != 404 {
		t.Fatalf("type mismatch: %v", err)
	}
	if _, err := svc.Find(t.Context(), actor, models.TypeInternal, uuid.New()); status(err) != 404 {
		t.Fatalf("missing: %v", err)
	}
}

func TestList_SkipsCAsTheActorCannotRead(t *testing.T) {
	svc, _, deps := newService(t)
	for _, name := range []string{"visible", "hidden"} {
		if _, err := svc.CreateInternal(t.Context(), actor, rootInput(name)); err != nil {
			t.Fatal(err)
		}
	}
	deps.unreadable["hidden"] = true
	views, err := svc.List(t.Context(), actor, projectID, models.TypeInternal)
	if err != nil || len(views) != 1 || views[0].CA.Name() != "visible" {
		t.Fatalf("list: %v %d", err, len(views))
	}
	deps.deniedProject[service.ProjectActionRead] = true
	if _, err := svc.List(t.Context(), actor, projectID, models.TypeInternal); status(err) != 403 {
		t.Fatalf("denied list: %v", err)
	}
}

func TestUpdate_PermissionOrderAndStateUnchangedOnRejection(t *testing.T) {
	svc, st, deps := newService(t)
	ca, err := svc.CreateInternal(t.Context(), actor, rootInput("root"))
	if err != nil {
		t.Fatal(err)
	}
	renamed := "renamed"
	protect := true

	deps.deniedResource[service.ActionEdit] = true
	if _, err := svc.Update(t.Context(), actor, models.TypeInternal, ca.ID(), service.UpdateInput{Name: &renamed}); status(err) != 403 {
		t.Fatalf("edit denied: %v", err)
	}
	deps.deniedResource[service.ActionEdit] = false
	deps.deniedResource[service.ActionManageDeleteProtection] = true
	if _, err := svc.Update(t.Context(), actor, models.TypeInternal, ca.ID(), service.UpdateInput{Name: &renamed, HasDeleteProtection: &protect}); status(err) != 403 {
		t.Fatalf("delete protection denied: %v", err)
	}
	unchanged, _ := st.FindByID(t.Context(), pgtx.Primary, ca.ID())
	if unchanged.Name() != "root" || unchanged.HasDeleteProtection() {
		t.Fatal("rejected update changed the CA")
	}
	// Same protection value: no ManageDeleteProtection check.
	off := false
	if _, err := svc.Update(t.Context(), actor, models.TypeInternal, ca.ID(), service.UpdateInput{Name: &renamed, HasDeleteProtection: &off}); err != nil {
		t.Fatalf("rename: %v", err)
	}
	saved, _ := st.FindByID(t.Context(), pgtx.Primary, ca.ID())
	if saved.Name() != "renamed" {
		t.Fatalf("name %q", saved.Name())
	}
}

func TestUpdate_ValidityChangeRebuildsCrl(t *testing.T) {
	svc, st, deps := newService(t)
	deps.plan.features[licensemodels.FeatureCaCrl] = true
	ca, err := svc.CreateInternal(t.Context(), actor, rootInput("root"))
	if err != nil {
		t.Fatal(err)
	}
	before, _ := st.FindCrl(t.Context(), pgtx.Primary, ca.ID())
	days := 30
	out, err := svc.Update(t.Context(), actor, models.TypeInternal, ca.ID(), service.UpdateInput{Revocation: models.RevocationSettings{CrlValidityDays: &days}})
	if err != nil || out.CrlWarning != "" {
		t.Fatalf("update: %v %+v", err, out)
	}
	after, _ := st.FindCrl(t.Context(), pgtx.Primary, ca.ID())
	if after.CrlNumber != before.CrlNumber+1 || !after.NextUpdate.Equal(now.AddDate(0, 0, 30)) {
		t.Fatalf("crl number %d -> %d, next %v", before.CrlNumber, after.CrlNumber, after.NextUpdate)
	}
	if len(deps.crlEvents) != 1 || deps.crlEvents[0] != models.CrlTriggerValidityChange {
		t.Fatalf("crl events %v", deps.crlEvents)
	}

	deps.plan.features[licensemodels.FeatureCaCrl] = false
	days = 14
	if _, err := svc.Update(t.Context(), actor, models.TypeInternal, ca.ID(), service.UpdateInput{Revocation: models.RevocationSettings{CrlValidityDays: &days}}); status(err) != 400 {
		t.Fatalf("custom validity without plan: %v", err)
	}
	if got, _ := st.FindByID(t.Context(), pgtx.Primary, ca.ID()); got.Internal().CrlValidityDays != 30 {
		t.Fatal("rejected update changed the CRL validity")
	}
}

func TestDelete_ProtectionProfilesAndGrants(t *testing.T) {
	svc, st, deps := newService(t)
	in := rootInput("root")
	in.HasDeleteProtection = true
	ca, err := svc.CreateInternal(t.Context(), actor, in)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Delete(t.Context(), actor, models.TypeInternal, ca.ID(), service.DeleteFromGenericRoute); status(err) != 400 {
		t.Fatalf("protected: %v", err)
	}
	off := false
	if _, err := svc.Update(t.Context(), actor, models.TypeInternal, ca.ID(), service.UpdateInput{HasDeleteProtection: &off}); err != nil {
		t.Fatal(err)
	}
	deps.profiles[ca.ID()] = []string{"web", "api"}
	_, err = svc.Delete(t.Context(), actor, models.TypeInternal, ca.ID(), service.DeleteFromGenericRoute)
	if status(err) != 400 || !strings.Contains(message(err), "certificate profiles: web, api") {
		t.Fatalf("in use: %v", err)
	}
	deps.profiles[ca.ID()] = nil
	deps.deniedResource[service.ActionDelete] = true
	if _, err := svc.Delete(t.Context(), actor, models.TypeInternal, ca.ID(), service.DeleteFromLegacyRoute); status(err) != 403 {
		t.Fatalf("delete denied: %v", err)
	}
	if len(projectCAs(t, st)) != 1 || len(deps.grantsDeleted) != 0 {
		t.Fatal("rejected deletes changed state")
	}
	deps.deniedResource[service.ActionDelete] = false
	deleted, err := svc.Delete(t.Context(), actor, models.TypeInternal, ca.ID(), service.DeleteFromLegacyRoute)
	if err != nil || deleted.CA.ID() != ca.ID() {
		t.Fatalf("delete: %v", err)
	}
	if len(projectCAs(t, st)) != 0 || len(deps.grantsDeleted) != 1 {
		t.Fatal("delete should remove the CA and its grants")
	}
}

func TestQuota_CountsBothCaps(t *testing.T) {
	svc, _, deps := newService(t)
	deps.plan.limits[licensemodels.LimitCertificateAuthorities] = 5
	if _, err := svc.CreateInternal(t.Context(), actor, rootInput("root")); err != nil {
		t.Fatal(err)
	}
	q, err := svc.Quota(t.Context(), actor, projectID)
	if err != nil || q.CertificateAuthorities.Used != 1 || *q.CertificateAuthorities.Limit != 5 || q.InternalCertificateAuthorities.Limit != nil {
		t.Fatalf("quota %+v %v", q, err)
	}
}

func TestCSR_IntermediateRequestCarriesCAExtensions(t *testing.T) {
	svc, _, deps := newService(t)
	in := rootInput("intermediate")
	in.Type, in.NotAfter = models.InternalIntermediate, nil
	ca, err := svc.CreateInternal(t.Context(), actor, in)
	if err != nil {
		t.Fatal(err)
	}
	two := 2
	out, err := svc.CSR(t.Context(), actor, ca.ID(), &two)
	if err != nil {
		t.Fatal(err)
	}
	block, _ := pem.Decode([]byte(out.CSR))
	csr, err := x509.ParseCertificateRequest(block.Bytes)
	if err != nil || csr.CheckSignature() != nil {
		t.Fatalf("csr: %v", err)
	}
	if csr.Subject.CommonName != "Root CA" || out.MaxPathLength != 2 || len(csr.Extensions) != 3 {
		t.Fatalf("csr subject %v, path %d, %d extensions", csr.Subject, out.MaxPathLength, len(csr.Extensions))
	}
	deps.deniedResource[service.ActionEdit] = true
	if _, err := svc.CSR(t.Context(), actor, ca.ID(), nil); status(err) != 403 {
		t.Fatalf("csr needs edit: %v", err)
	}
}

func TestCerts_ActiveListByIDAndDER(t *testing.T) {
	svc, _, deps := newService(t)
	ca, err := svc.CreateInternal(t.Context(), actor, rootInput("root"))
	if err != nil {
		t.Fatal(err)
	}
	_, active, err := svc.ActiveCert(t.Context(), actor, ca.ID())
	if err != nil || active.CertificateChain != "" || active.SerialNumber != *ca.Internal().SerialNumber {
		t.Fatalf("active: %v %+v", err, active)
	}
	if !strings.HasPrefix(active.Certificate, "-----BEGIN CERTIFICATE-----\n") || strings.HasSuffix(active.Certificate, "\n") {
		t.Fatalf("pem: %q", active.Certificate)
	}
	_, all, err := svc.ListCerts(t.Context(), actor, ca.ID())
	if err != nil || len(all) != 1 || all[0].Version != 1 {
		t.Fatalf("list: %v %d", err, len(all))
	}
	_, detail, err := svc.CertByID(t.Context(), actor, ca.ID(), active.CertID)
	if err != nil || detail.MaxPathLength == nil || *detail.MaxPathLength != -1 {
		t.Fatalf("by id: %v", err)
	}
	if _, _, err := svc.CertByID(t.Context(), actor, ca.ID(), uuid.New()); status(err) != 404 {
		t.Fatalf("unknown cert: %v", err)
	}
	der, err := svc.CertDER(t.Context(), ca.ID(), active.CertID)
	if err != nil || !bytes.Equal(der, active.Parsed.Raw) {
		t.Fatalf("der: %v", err)
	}
	if _, err := svc.CertDER(t.Context(), uuid.New(), active.CertID); status(err) != 404 {
		t.Fatalf("der of another CA: %v", err)
	}
	deps.deniedResource[service.ActionRead] = true
	if _, _, err := svc.ActiveCert(t.Context(), actor, ca.ID()); status(err) != 403 {
		t.Fatalf("read denied: %v", err)
	}
	if _, _, err := svc.ActiveCertPublic(t.Context(), ca.ID()); err != nil {
		t.Fatalf("public read needs no permission: %v", err)
	}

	in := rootInput("pending")
	in.Type, in.NotAfter = models.InternalIntermediate, nil
	pending, _ := svc.CreateInternal(t.Context(), actor, in)
	if _, _, err := svc.ActiveCert(t.Context(), actor, pending.ID()); status(err) != 400 {
		t.Fatalf("no certificate is checked before permission: %v", err)
	}
}

func TestSignIntermediateThenImport_AttachesTheParentInTheProject(t *testing.T) {
	svc, st, deps := newService(t)
	deps.plan.features[licensemodels.FeaturePkiExternalIntermediateCa] = true
	root, err := svc.CreateInternal(t.Context(), actor, rootInput("root"))
	if err != nil {
		t.Fatal(err)
	}
	in := rootInput("intermediate")
	in.Type, in.NotAfter, in.CommonName = models.InternalIntermediate, nil, "Intermediate CA"
	sub, err := svc.CreateInternal(t.Context(), actor, in)
	if err != nil {
		t.Fatal(err)
	}
	csr, err := svc.CSR(t.Context(), actor, sub.ID(), nil)
	if err != nil {
		t.Fatal(err)
	}
	signIn := service.SignIntermediateInput{CSR: csr.CSR, NotAfter: now.AddDate(1, 0, 0), MaxPathLength: -1}

	late := now.AddDate(20, 0, 0)
	if _, err := svc.SignIntermediate(t.Context(), actor, root.ID(), service.SignIntermediateInput{CSR: csr.CSR, NotAfter: late, MaxPathLength: -1}); status(err) != 400 || !strings.Contains(message(err), "is after the CA certificate's notAfter") {
		t.Fatalf("notAfter past the CA: %v", err)
	}
	if _, err := svc.SignIntermediate(t.Context(), actor, root.ID(), service.SignIntermediateInput{CSR: "junk", NotAfter: signIn.NotAfter, MaxPathLength: -1}); status(err) != 400 {
		t.Fatalf("bad csr: %v", err)
	}
	signed, err := svc.SignIntermediate(t.Context(), actor, root.ID(), signIn)
	if err != nil {
		t.Fatal(err)
	}
	if signed.Parsed.Subject.CommonName != "Intermediate CA" || len(signed.Parsed.CRLDistributionPoints) != 1 || len(signed.Parsed.IssuingCertificateURL) != 1 {
		t.Fatalf("signed: %+v", signed.Parsed.Subject)
	}
	if signed.CertificateChain != signed.IssuingCaCertificate {
		t.Fatalf("chain of a root-signed CA is the root: %q", signed.CertificateChain)
	}

	if _, err := svc.Import(t.Context(), actor, root.ID(), service.ImportInput{Certificate: signed.Certificate, CertificateChain: signed.CertificateChain}); status(err) != 400 {
		t.Fatalf("root import: %v", err)
	}
	if _, err := svc.Import(t.Context(), actor, sub.ID(), service.ImportInput{Certificate: signed.Certificate, CertificateChain: "junk"}); status(err) != 400 {
		t.Fatalf("bad chain: %v", err)
	}
	if got, _ := st.FindByID(t.Context(), pgtx.Primary, sub.ID()); got.Status() != models.StatusPendingCertificate {
		t.Fatal("rejected import changed the CA")
	}
	imported, err := svc.Import(t.Context(), actor, sub.ID(), service.ImportInput{Certificate: signed.Certificate, CertificateChain: signed.CertificateChain})
	if err != nil {
		t.Fatal(err)
	}
	if imported.Status() != models.StatusActive || imported.Internal().ParentCaID == nil || *imported.Internal().ParentCaID != root.ID() {
		t.Fatalf("imported: %v parent %v", imported.Status(), imported.Internal().ParentCaID)
	}
	if _, err := svc.Import(t.Context(), actor, sub.ID(), service.ImportInput{Certificate: signed.Certificate, CertificateChain: signed.CertificateChain}); status(err) != 400 {
		t.Fatalf("reimport under an internal parent: %v", err)
	}
}

func TestRenew_RootExtendsValidityAndRejectsShorterNotAfter(t *testing.T) {
	svc, st, _ := newService(t)
	root, err := svc.CreateInternal(t.Context(), actor, rootInput("root"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Renew(t.Context(), actor, root.ID(), now.AddDate(5, 0, 0)); status(err) != 400 {
		t.Fatalf("shorter renewal: %v", err)
	}
	if got, _ := st.FindByID(t.Context(), pgtx.Primary, root.ID()); *got.Internal().ActiveCaCertID != *root.Internal().ActiveCaCertID {
		t.Fatal("rejected renewal changed the active certificate")
	}
	renewed, err := svc.Renew(t.Context(), actor, root.ID(), now.AddDate(20, 0, 0))
	if err != nil {
		t.Fatal(err)
	}
	if renewed.CertID == *root.Internal().ActiveCaCertID || *renewed.CA.Internal().ActiveCaCertID != renewed.CertID || renewed.CertificateChain != "" {
		t.Fatalf("renewed: %+v", renewed)
	}
	_, all, _ := svc.ListCerts(t.Context(), actor, root.ID())
	if len(all) != 2 || all[1].Version != 2 {
		t.Fatalf("versions: %d", len(all))
	}
}

func TestRegenerateCrl(t *testing.T) {
	svc, st, deps := newService(t)
	ca, err := svc.CreateInternal(t.Context(), actor, rootInput("root"))
	if err != nil {
		t.Fatal(err)
	}
	before, _ := st.FindCrl(t.Context(), pgtx.Primary, ca.ID())

	if _, err := svc.RegenerateCrl(t.Context(), actor, ca.ID()); status(err) != 400 {
		t.Fatalf("without the CA CRL plan: %v", err)
	}
	if got, _ := st.FindCrl(t.Context(), pgtx.Primary, ca.ID()); got.CrlNumber != before.CrlNumber {
		t.Fatal("rejected regeneration changed the CRL")
	}

	deps.plan.features[licensemodels.FeatureCaCrl] = true
	out, err := svc.RegenerateCrl(t.Context(), actor, ca.ID())
	if err != nil {
		t.Fatal(err)
	}
	if out.Crl.CrlNumber != before.CrlNumber+1 || !strings.HasPrefix(out.PEM, "-----BEGIN X509 CRL-----") {
		t.Fatalf("crl %+v", out.Crl)
	}
	if len(deps.crlEvents) != 1 || deps.crlEvents[0] != models.CrlTriggerManual {
		t.Fatalf("crl events %v", deps.crlEvents)
	}
	if _, err := svc.RegenerateCrl(t.Context(), actor, uuid.New()); status(err) != 404 {
		t.Fatalf("unknown CA: %v", err)
	}
}

func TestGenerateRootCert_ReplacesTheActiveCertificate(t *testing.T) {
	svc, st, deps := newService(t)
	root, err := svc.CreateInternal(t.Context(), actor, rootInput("root"))
	if err != nil {
		t.Fatal(err)
	}
	firstCert := *root.Internal().ActiveCaCertID
	in := service.GenerateCertInput{NotBefore: now, NotAfter: now.AddDate(5, 0, 0), MaxPathLength: 2}

	deps.deniedResource[service.ActionEdit] = true
	if _, err := svc.GenerateRootCert(t.Context(), actor, root.ID(), in); status(err) != 403 {
		t.Fatalf("without edit access: %v", err)
	}
	deps.deniedResource[service.ActionEdit] = false
	past := in
	past.NotAfter = now.Add(-time.Hour)
	if _, err := svc.GenerateRootCert(t.Context(), actor, root.ID(), past); status(err) != 400 {
		t.Fatalf("notAfter in the past: %v", err)
	}
	if got, _ := st.FindByID(t.Context(), pgtx.Primary, root.ID()); *got.Internal().ActiveCaCertID != firstCert {
		t.Fatal("rejected generation changed the active certificate")
	}

	out, err := svc.GenerateRootCert(t.Context(), actor, root.ID(), in)
	if err != nil {
		t.Fatal(err)
	}
	if out.CertID == firstCert || *out.CA.Internal().ActiveCaCertID != out.CertID || out.CertificateChain != "" {
		t.Fatalf("generated %+v", out)
	}
	cert, err := x509util.ParseCertificatePEM(out.Certificate)
	if err != nil || cert.MaxPathLen != 2 || !cert.NotAfter.Equal(in.NotAfter) || x509util.SerialToHex(cert.SerialNumber) != out.SerialNumber {
		t.Fatalf("certificate %+v, %v", cert, err)
	}
	if rows, _ := st.ListCerts(t.Context(), root.ID()); len(rows) != 2 || rows[1].Version != 2 {
		t.Fatalf("certificate versions %+v", rows)
	}

	in2 := rootInput("intermediate")
	in2.Type, in2.NotAfter = models.InternalIntermediate, nil
	sub, _ := svc.CreateInternal(t.Context(), actor, in2)
	if _, err := svc.GenerateRootCert(t.Context(), actor, sub.ID(), in); status(err) != 400 || message(err) != "Certificate generation is only available for root CAs" {
		t.Fatalf("intermediate: %v", err)
	}
}

func TestGenerateIntermediateCert_SignsUnderTheParent(t *testing.T) {
	svc, st, _ := newService(t)
	root, err := svc.CreateInternal(t.Context(), actor, rootInput("root"))
	if err != nil {
		t.Fatal(err)
	}
	in := rootInput("intermediate")
	in.Type, in.NotAfter, in.CommonName = models.InternalIntermediate, nil, "Intermediate CA"
	sub, err := svc.CreateInternal(t.Context(), actor, in)
	if err != nil {
		t.Fatal(err)
	}
	gen := service.GenerateCertInput{NotBefore: now, NotAfter: now.AddDate(1, 0, 0), MaxPathLength: 0}

	if _, err := svc.GenerateIntermediateCert(t.Context(), actor, sub.ID(), uuid.New(), gen); status(err) != 404 {
		t.Fatalf("unknown parent: %v", err)
	}
	tooLate := gen
	tooLate.NotAfter = now.AddDate(50, 0, 0)
	if _, err := svc.GenerateIntermediateCert(t.Context(), actor, sub.ID(), root.ID(), tooLate); status(err) != 400 {
		t.Fatalf("notAfter past the parent: %v", err)
	}
	if got, _ := st.FindByID(t.Context(), pgtx.Primary, sub.ID()); got.Status() != models.StatusPendingCertificate {
		t.Fatal("rejected generation changed the CA")
	}

	out, err := svc.GenerateIntermediateCert(t.Context(), actor, sub.ID(), root.ID(), gen)
	if err != nil {
		t.Fatal(err)
	}
	saved, _ := st.FindByID(t.Context(), pgtx.Primary, sub.ID())
	if saved.Status() != models.StatusActive || *saved.Internal().ParentCaID != root.ID() || *saved.Internal().ActiveCaCertID != out.CertID {
		t.Fatalf("saved CA %+v", saved.Internal())
	}
	cert, err := x509util.ParseCertificatePEM(out.Certificate)
	if err != nil || cert.Subject.CommonName != "Intermediate CA" || !cert.MaxPathLenZero {
		t.Fatalf("certificate %+v, %v", cert, err)
	}
	if cfg, _ := st.FindSigningConfig(t.Context(), pgtx.Primary, saved.Internal().ID); cfg == nil || !cfg.SignedByInternalParent(root.ID()) {
		t.Fatalf("signing config %+v", cfg)
	}
	if _, err := svc.GenerateIntermediateCert(t.Context(), actor, root.ID(), root.ID(), gen); status(err) != 400 {
		t.Fatalf("root under itself: %v", err)
	}
}

func TestNamedInternalCA_FindUpdateDelete(t *testing.T) {
	svc, st, deps := newService(t)
	ca, err := svc.CreateInternal(t.Context(), actor, rootInput("named"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.FindInternalByName(t.Context(), actor, projectID, "missing"); status(err) != 404 || message(err) != `Could not find certificate authority with name "missing" in project "project-1"` {
		t.Fatalf("missing: %v", err)
	}
	deps.deniedProject[service.ProjectActionRead] = true
	if _, err := svc.FindInternalByName(t.Context(), actor, projectID, "named"); status(err) != 403 {
		t.Fatalf("without read: %v", err)
	}
	deps.deniedProject[service.ProjectActionRead] = false
	v, err := svc.FindInternalByName(t.Context(), actor, projectID, "named")
	if err != nil || v.CA.ID() != ca.ID() {
		t.Fatalf("find: %v", err)
	}

	renamed, disabled := "renamed", models.StatusDisabled
	deps.deniedResource[service.ActionEdit] = true
	if _, err := svc.UpdateInternalByName(t.Context(), actor, projectID, "named", &renamed, &disabled); status(err) != 403 {
		t.Fatalf("update without edit: %v", err)
	}
	if got, _ := st.FindByID(t.Context(), pgtx.Primary, ca.ID()); got.Name() != "named" {
		t.Fatal("rejected update renamed the CA")
	}
	deps.deniedResource[service.ActionEdit] = false
	v, err = svc.UpdateInternalByName(t.Context(), actor, projectID, "named", &renamed, &disabled)
	if err != nil || v.CA.Name() != "renamed" || v.CA.Status() != models.StatusDisabled {
		t.Fatalf("update: %+v, %v", v, err)
	}

	deps.deniedResource[service.ActionDelete] = true
	if _, err := svc.DeleteInternalByName(t.Context(), actor, projectID, "renamed"); status(err) != 403 {
		t.Fatalf("delete without delete: %v", err)
	}
	deps.deniedResource[service.ActionDelete] = false
	if _, err := svc.DeleteInternalByName(t.Context(), actor, projectID, "renamed"); err != nil {
		t.Fatal(err)
	}
	if got, _ := st.FindByID(t.Context(), pgtx.Primary, ca.ID()); got != nil {
		t.Fatal("CA still there after delete")
	}
}

func TestListAllTypes_InternalFirst(t *testing.T) {
	svc, _, _ := newService(t)
	a, _ := svc.CreateInternal(t.Context(), actor, rootInput("a"))
	b, _ := svc.CreateInternal(t.Context(), actor, rootInput("b"))
	views, err := svc.ListAllTypes(t.Context(), actor, projectID)
	if err != nil || len(views) != 2 || views[0].CA.ID() != a.ID() || views[1].CA.ID() != b.ID() {
		t.Fatalf("list %v, %v", views, err)
	}
}

func TestListTemplates_FiltersByTemplateReadPermission(t *testing.T) {
	svc, _, deps := newService(t)
	ca, err := svc.CreateInternal(t.Context(), actor, rootInput("root"))
	if err != nil {
		t.Fatal(err)
	}
	deps.templates = []service.CertificateTemplate{{ID: uuid.New(), CaID: ca.ID(), Name: "web"}, {ID: uuid.New(), CaID: ca.ID(), Name: "secret"}, {ID: uuid.New(), CaID: uuid.New(), Name: "other"}}
	deps.unreadable["secret"] = true
	_, got, err := svc.ListTemplates(t.Context(), actor, ca.ID())
	if err != nil || len(got) != 1 || got[0].Name != "web" {
		t.Fatalf("templates %+v, %v", got, err)
	}
	if _, _, err := svc.ListTemplates(t.Context(), actor, uuid.New()); status(err) != 404 {
		t.Fatalf("missing CA: %v", err)
	}
}
