package service

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"errors"
	"log/slog"
	"math/big"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certificate/models"
	certificatetest "github.com/infisical/api/internal/domain/certificates/certificate/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/pg/sqlfilter"
)

type fakeAbility struct{ denied map[Action]bool }

func (a fakeAbility) Can(action Action, _ PermissionSubject) bool { return !a.denied[action] }

func (a fakeAbility) Assert(action Action, s PermissionSubject) error {
	if a.Can(action, s) {
		return nil
	}
	return errutil.Forbidden("You are not allowed to %s on certificates", action).WithName("PermissionDenied")
}

func (a fakeAbility) AssertAny(action Action) error { return a.Assert(action, PermissionSubject{}) }

func (fakeAbility) ReadFilters() sqlfilter.PermissionRules { return sqlfilter.PermissionRules{} }

func (a fakeAbility) IsAdmin() bool { return !a.denied["admin"] }

type fakePermission struct {
	denied   map[Action]bool
	noAccess bool
}

func (p *fakePermission) Certificates(context.Context, *auth.Identity, string) (CertificateAbility, error) {
	if p.noAccess {
		return nil, errutil.Forbidden("You are not a member of this project")
	}
	return fakeAbility{p.denied}, nil
}

type fakeApplications struct {
	allow bool
	apps  map[uuid.UUID]Application
}

func (a fakeApplications) CanActOnCertificate(context.Context, *auth.Identity, string, uuid.UUID, Action) (bool, error) {
	return a.allow, nil
}

func (a fakeApplications) Find(_ context.Context, id uuid.UUID) (*Application, error) {
	if app, ok := a.apps[id]; ok {
		return &app, nil
	}
	return nil, nil
}

func (fakeApplications) Name(context.Context, uuid.UUID) (*string, error) {
	n := "payments"
	return &n, nil
}

type fakeProjects struct{ orgs map[string]uuid.UUID }

func (p fakeProjects) InOrg(_ context.Context, projectID string, orgID uuid.UUID) (bool, error) {
	return p.orgs[projectID] == orgID, nil
}

type plainCrypto struct{}

func (plainCrypto) Decrypt(_ context.Context, _ string, ct []byte) ([]byte, error) { return ct, nil }

type noChains struct{}

func (noChains) Chain(context.Context, uuid.UUID) (string, error) {
	return "", errors.New("unexpected")
}

type noNames struct{}

func (noNames) Name(context.Context, string, string) (*string, error) { return nil, nil }

type harness struct {
	svc        *Service
	store      *certificatetest.FakeStore
	permission *fakePermission
	apps       *fakeApplications
	actor      *auth.Identity
	projectID  string
	syncs      *fakeSyncs
	limits     *fakeLimits
}

// fakeLimits caps every Application at max live certificates; nil is uncapped.
type fakeLimits struct{ max *int }

func (l *fakeLimits) AssertCertificatesPerApplication(ctx context.Context, _ uuid.UUID, count func(context.Context) (int, error)) error {
	if l.max == nil {
		return nil
	}
	used, err := count(ctx)
	if err != nil {
		return err
	}
	if used+1 > *l.max {
		return errutil.BadRequest("This application already holds the maximum of %d active certificates.", *l.max).WithName("ResourceLimitExceeded")
	}
	return nil
}

type fakeSyncs struct {
	reconciled []uuid.UUID
	unlinked   []uuid.UUID
}

func (f *fakeSyncs) CertificateDeleted(_ context.Context, _ *auth.Identity, _ *models.Certificate, syncIDs []uuid.UUID) {
	f.unlinked = append(f.unlinked, syncIDs...)
}

func (f *fakeSyncs) ReconcileFilters(_ context.Context, certID, _ uuid.UUID) error {
	f.reconciled = append(f.reconciled, certID)
	return nil
}

func newHarness(t *testing.T) *harness {
	t.Helper()
	h := &harness{store: certificatetest.NewFakeStore(), permission: &fakePermission{denied: map[Action]bool{}},
		apps: &fakeApplications{apps: map[uuid.UUID]Application{}}, projectID: uuid.NewString()}
	h.actor = &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()}
	h.store.AddProject(h.projectID, h.actor.OrgID)
	h.syncs = &fakeSyncs{}
	h.limits = &fakeLimits{}
	h.svc = New(t.Context(), slog.New(slog.DiscardHandler), &Deps{
		Store: h.store, Permission: h.permission, Applications: h.apps,
		Projects: fakeProjects{map[string]uuid.UUID{h.projectID: h.actor.OrgID}},
		Crypto:   plainCrypto{}, CaChains: noChains{}, ActorNames: noNames{},
		Tx:    pgtx.NewInMemoryRunner(Stores{Certificates: h.store}, h.store.Snapshot),
		Syncs: h.syncs, DeletedSyncs: h.syncs, Limits: h.limits,
	})
	return h
}

func selfSigned(t *testing.T) ([]byte, string) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tpl := &x509.Certificate{SerialNumber: big.NewInt(42), Subject: pkix.Name{CommonName: "example.com", Organization: []string{"Acme"}},
		NotBefore: time.Now(), NotAfter: time.Now().Add(time.Hour), BasicConstraintsValid: true}
	der, err := x509.CreateCertificate(rand.Reader, tpl, tpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	return der, "-----BEGIN PRIVATE KEY-----\nkey\n-----END PRIVATE KEY-----\n"
}

func (h *harness) addCert(t *testing.T, mutate func(*models.Record)) *models.Certificate {
	t.Helper()
	rec := certificatetest.NewCertificate(t, h.projectID, uuid.NewString()).Record()
	if mutate != nil {
		mutate(&rec)
	}
	cert, err := h.store.Create(t.Context(), models.Restore(rec))
	if err != nil {
		t.Fatal(err)
	}
	der, key := selfSigned(t)
	chain := []byte("chain\n")
	if err := h.store.CreateBody(t.Context(), cert.ID(), models.Body{EncryptedCertificate: der, EncryptedCertificateChain: chain}); err != nil {
		t.Fatal(err)
	}
	if err := h.store.CreateSecret(t.Context(), cert.ID(), []byte(key)); err != nil {
		t.Fatal(err)
	}
	return cert
}

func byID(c *models.Certificate) Lookup { id := c.ID(); return Lookup{ID: &id} }

func statusOf(err error) int {
	var e *errutil.Error
	if errors.As(err, &e) {
		return e.Status
	}
	return 0
}

func TestGet(t *testing.T) {
	h := newHarness(t)
	cert := h.addCert(t, nil)

	view, err := h.svc.Get(t.Context(), h.actor, GetInput{Lookup: byID(cert)})
	if err != nil {
		t.Fatal(err)
	}
	if view.Subject == nil || view.Subject.Organization != "Acme" || view.Fingerprints == nil || !strings.Contains(view.Fingerprints.Sha256, ":") {
		t.Fatalf("legacy certificate details not parsed from body: %+v", view)
	}
	if !view.Details.HasPrivateKey {
		t.Fatal("hasPrivateKey should be true")
	}

	bySerial, err := h.svc.Get(t.Context(), h.actor, GetInput{Lookup: Lookup{SerialNumber: cert.SerialNumber()}})
	if err != nil || bySerial.Details.Certificate.ID() != cert.ID() {
		t.Fatalf("by serial = %v, %v", bySerial, err)
	}
}

func TestGet_Rejections(t *testing.T) {
	h := newHarness(t)
	cert := h.addCert(t, nil)
	other := &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()}

	if _, err := h.svc.Get(t.Context(), h.actor, GetInput{}); statusOf(err) != 400 {
		t.Fatalf("no lookup: %v", err)
	}
	missing := uuid.New()
	_, err := h.svc.Get(t.Context(), h.actor, GetInput{Lookup: Lookup{ID: &missing}})
	if statusOf(err) != 404 || !strings.Contains(err.Error(), "Certificate with ID '"+missing.String()+"' not found") {
		t.Fatalf("missing: %v", err)
	}
	if _, err := h.svc.Get(t.Context(), other, GetInput{Lookup: byID(cert)}); statusOf(err) != 404 {
		t.Fatalf("other org should see 404, got %v", err)
	}
	h.permission.denied[ActionRead] = true
	if _, err := h.svc.Get(t.Context(), h.actor, GetInput{Lookup: byID(cert)}); statusOf(err) != 403 {
		t.Fatalf("denied read: %v", err)
	}
}

func TestGet_ApplicationGrantsRead(t *testing.T) {
	h := newHarness(t)
	appID := uuid.New()
	cert := h.addCert(t, func(r *models.Record) { r.ApplicationID = &appID })
	h.permission.denied[ActionRead] = true
	h.apps.allow = true
	if _, err := h.svc.Get(t.Context(), h.actor, GetInput{Lookup: byID(cert)}); err != nil {
		t.Fatalf("application grant should allow read: %v", err)
	}
}

func TestDeletedCertificate(t *testing.T) {
	h := newHarness(t)
	cert := h.addCert(t, nil)
	deletedAt := time.Date(2026, 3, 1, 12, 0, 0, 0, time.UTC)
	h.store.MarkDeleted(cert.ID(), deletedAt)

	_, err := h.svc.Get(t.Context(), h.actor, GetInput{Lookup: byID(cert)})
	if statusOf(err) != 404 || !strings.Contains(err.Error(), "was deleted on 2026-03-01T12:00:00.000Z.") {
		t.Fatalf("deleted get: %v", err)
	}
	if _, err := h.svc.Get(t.Context(), h.actor, GetInput{Lookup: byID(cert), IncludeDeleted: true}); err != nil {
		t.Fatalf("includeDeleted: %v", err)
	}
	for name, call := range map[string]func() error{
		"body":        func() error { _, err := h.svc.GetBody(t.Context(), h.actor, byID(cert)); return err },
		"bundle":      func() error { _, err := h.svc.GetBundle(t.Context(), h.actor, byID(cert)); return err },
		"private key": func() error { _, err := h.svc.GetPrivateKey(t.Context(), h.actor, byID(cert)); return err },
	} {
		err := call()
		if statusOf(err) != 400 || !strings.Contains(err.Error(), "Its certificate and private key are no longer available.") {
			t.Fatalf("%s of deleted certificate: %v", name, err)
		}
	}
}

func TestBodyAndBundle(t *testing.T) {
	h := newHarness(t)
	cert := h.addCert(t, nil)
	body, err := h.svc.GetBody(t.Context(), h.actor, byID(cert))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(body.CertificatePEM, "-----BEGIN CERTIFICATE-----") || body.CertificateChain == nil || body.PrivateKey != nil {
		t.Fatalf("body = %+v", body)
	}
	bundle, err := h.svc.GetBundle(t.Context(), h.actor, byID(cert))
	if err != nil || bundle.PrivateKey == nil {
		t.Fatalf("bundle = %+v, %v", bundle, err)
	}
}

func TestPrivateKey(t *testing.T) {
	h := newHarness(t)
	cert := h.addCert(t, nil)
	m, err := h.svc.GetPrivateKey(t.Context(), h.actor, byID(cert))
	if err != nil || m.PrivateKey == nil || !strings.Contains(*m.PrivateKey, "PRIVATE KEY") {
		t.Fatalf("private key = %+v, %v", m, err)
	}

	h.permission.denied[ActionReadPrivateKey] = true
	if _, err := h.svc.GetPrivateKey(t.Context(), h.actor, byID(cert)); statusOf(err) != 403 {
		t.Fatalf("denied: %v", err)
	}

	appID := uuid.New()
	inApp := h.addCert(t, func(r *models.Record) { r.ApplicationID = &appID })
	h.permission.denied = map[Action]bool{}
	_, err = h.svc.GetPrivateKey(t.Context(), h.actor, byID(inApp))
	if statusOf(err) != 403 || !strings.Contains(err.Error(), "You don't have permission to read this certificate's private key") {
		t.Fatalf("application certificate without application grant: %v", err)
	}
	h.apps.allow = true
	if m, err := h.svc.GetPrivateKey(t.Context(), h.actor, byID(inApp)); err != nil || *m.ApplicationName != "payments" {
		t.Fatalf("application grant: %+v, %v", m, err)
	}
}

func TestNoProjectAccess(t *testing.T) {
	h := newHarness(t)
	cert := h.addCert(t, nil)
	h.permission.noAccess = true
	if _, err := h.svc.GetBody(t.Context(), h.actor, byID(cert)); statusOf(err) != 403 {
		t.Fatalf("no access: %v", err)
	}
	if got, _ := h.store.FindByID(t.Context(), cert.ID()); got == nil || got.IsDeleted() {
		t.Fatal("a refused read must not change the certificate")
	}
}
