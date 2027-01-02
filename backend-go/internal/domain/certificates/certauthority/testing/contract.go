package certauthoritytest

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certauthority/models"
	"github.com/infisical/api/internal/domain/certificates/certauthority/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Fixture is a project the contract may create CAs in, the org that owns it, and an app connection of
// that org for external signing configs.
type Fixture struct {
	ProjectID       string
	OrgID           uuid.UUID
	AppConnectionID uuid.UUID
}

// NewInternalCA builds an unsaved root CA named name.
func NewInternalCA(t *testing.T, projectID, name string) *models.CA {
	t.Helper()
	ca, err := models.NewInternal(models.NewInternalInput{
		ProjectID: projectID, Name: name,
		Internal: models.Internal{
			Type: models.InternalRoot, FriendlyName: "CN=" + name, CommonName: name, DN: "CN=" + name,
			KeyAlgorithm: "EC_prime256v1", CrlValidityDays: models.DefaultCrlValidityDays,
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	return ca
}

func newChildCA(t *testing.T, projectID, name string, parentID uuid.UUID) *models.CA {
	t.Helper()
	ca, err := models.NewInternal(models.NewInternalInput{
		ProjectID: projectID, Name: name,
		Internal: models.Internal{
			Type: models.InternalIntermediate, ParentCaID: &parentID, FriendlyName: "CN=" + name, CommonName: name, DN: "CN=" + name,
			KeyAlgorithm: "EC_prime256v1", CrlValidityDays: models.DefaultCrlValidityDays,
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	return ca
}

// RunStoreContract checks behavior every store.Store implementation must share.
func RunStoreContract(t *testing.T, s store.Store, newFixture func(t *testing.T) Fixture) {
	ctx := context.Background()

	t.Run("create, find and list", func(t *testing.T) {
		fx := newFixture(t)
		created, err := s.Create(ctx, NewInternalCA(t, fx.ProjectID, "root-a"))
		if err != nil {
			t.Fatal(err)
		}
		if created.ID() == uuid.Nil || created.Status() != models.StatusPendingCertificate || !created.IsInternal() {
			t.Fatalf("unexpected created CA %+v", created.Record())
		}
		if got := created.Internal(); got.CrlValidityDays != 7 || len(got.CrlDistributionPointUrls) != 0 || got.CommonName != "root-a" {
			t.Fatalf("internal config not stored: %+v", got)
		}
		found, err := s.FindByID(ctx, pgtx.Primary, created.ID())
		if err != nil || found == nil || found.Name() != "root-a" {
			t.Fatalf("FindByID = %v, %v", found, err)
		}
		byName, err := s.FindByName(ctx, fx.ProjectID, "root-a")
		if err != nil || byName == nil || byName.ID() != created.ID() {
			t.Fatalf("FindByName = %v, %v", byName, err)
		}
		missing, err := s.FindByID(ctx, pgtx.Primary, uuid.New())
		if err != nil || missing != nil {
			t.Fatalf("missing CA = %v, %v", missing, err)
		}
		if _, err := s.Create(ctx, NewInternalCA(t, fx.ProjectID, "root-b")); err != nil {
			t.Fatal(err)
		}
		internal := models.TypeInternal
		list, err := s.ListByProject(ctx, fx.ProjectID, &internal)
		if err != nil || len(list) != 2 || list[0].Name() != "root-a" {
			t.Fatalf("ListByProject = %v, %v", list, err)
		}
		acme := models.TypeACME
		if list, _ := s.ListByProject(ctx, fx.ProjectID, &acme); len(list) != 0 {
			t.Fatalf("ACME list should be empty, got %d", len(list))
		}
		if n, err := s.CountInOrgTree(ctx, &fx.OrgID, true); err != nil || n < 2 {
			t.Fatalf("CountInOrgTree = %d, %v", n, err)
		}
		if n, err := s.CountInOrgTree(ctx, nil, false); err != nil || n < 2 {
			t.Fatalf("instance-wide CountInOrgTree = %d, %v", n, err)
		}
	})

	t.Run("duplicate name in a project is refused", func(t *testing.T) {
		fx := newFixture(t)
		if _, err := s.Create(ctx, NewInternalCA(t, fx.ProjectID, "dup")); err != nil {
			t.Fatal(err)
		}
		if _, err := s.Create(ctx, NewInternalCA(t, fx.ProjectID, "dup")); !errors.Is(err, store.ErrDuplicateName) {
			t.Fatalf("expected ErrDuplicateName, got %v", err)
		}
	})

	t.Run("save installs a certificate and updates settings", func(t *testing.T) {
		fx := newFixture(t)
		ca, err := s.Create(ctx, NewInternalCA(t, fx.ProjectID, "save"))
		if err != nil {
			t.Fatal(err)
		}
		secret, err := s.CreateSecret(ctx, &models.Secret{CaID: ca.ID(), EncryptedPrivateKey: []byte("key"), KeySource: models.KeySourceInfisical})
		if err != nil || secret.ID == uuid.Nil {
			t.Fatalf("CreateSecret = %v, %v", secret, err)
		}
		cert, err := s.CreateCert(ctx, &models.Cert{CaID: ca.ID(), EncryptedCertificate: []byte("c"), EncryptedCertificateChain: []byte{}, Version: 1, CaSecretID: secret.ID})
		if err != nil {
			t.Fatal(err)
		}
		now := time.Now().UTC().Truncate(time.Second)
		if err := ca.InstallCertificate(models.InstalledCertificate{CertID: cert.ID, SerialNumber: "01", NotBefore: now, NotAfter: now.Add(time.Hour)}); err != nil {
			t.Fatal(err)
		}
		days, on := 30, true
		if err := ca.UpdateRevocationSettings(models.RevocationSettings{CrlValidityDays: &days, IsOcspEnabled: &on, SetCrlDistributionPointUrls: true, CrlDistributionPointUrls: []string{"https://crl.example.com"}}); err != nil {
			t.Fatal(err)
		}
		ca.Rename("renamed")
		saved, err := s.Save(ctx, ca)
		if err != nil {
			t.Fatal(err)
		}
		in := saved.Internal()
		if saved.Name() != "renamed" || saved.Status() != models.StatusActive || in.ActiveCaCertID == nil || *in.ActiveCaCertID != cert.ID ||
			in.CrlValidityDays != 30 || !in.IsOcspEnabled || len(in.CrlDistributionPointUrls) != 1 || !in.NotAfter.Equal(now.Add(time.Hour)) {
			t.Fatalf("save did not persist: %+v %+v", saved.Record(), in)
		}
		found, err := s.FindSecret(ctx, pgtx.Primary, ca.ID())
		if err != nil || found == nil || string(found.EncryptedPrivateKey) != "key" || found.KeySource != models.KeySourceInfisical {
			t.Fatalf("FindSecret = %+v, %v", found, err)
		}
		if _, err := s.CreateCert(ctx, &models.Cert{CaID: ca.ID(), EncryptedCertificate: []byte("c2"), EncryptedCertificateChain: []byte("chain"), Version: 2, CaSecretID: secret.ID}); err != nil {
			t.Fatal(err)
		}
		certs, err := s.ListCerts(ctx, ca.ID())
		if err != nil || len(certs) != 2 || certs[0].Version != 1 || certs[1].Version != 2 {
			t.Fatalf("ListCerts = %v, %v", certs, err)
		}
		if got, _ := s.FindCert(ctx, pgtx.Replica, certs[1].ID); got == nil || string(got.EncryptedCertificateChain) != "chain" {
			t.Fatalf("FindCert = %+v", got)
		}
	})

	t.Run("CRL is replaced only while its number is unchanged", func(t *testing.T) {
		fx := newFixture(t)
		ca, _ := s.Create(ctx, NewInternalCA(t, fx.ProjectID, "crl"))
		secret, _ := s.CreateSecret(ctx, &models.Secret{CaID: ca.ID(), EncryptedPrivateKey: []byte("k"), KeySource: models.KeySourceInfisical})
		now := time.Now().UTC().Truncate(time.Second)
		next := now.Add(time.Hour)
		crl, err := s.CreateCrl(ctx, &models.Crl{CaID: ca.ID(), EncryptedCrl: []byte("v1"), CaSecretID: secret.ID, ThisUpdate: &now, NextUpdate: &next, CrlNumber: 10})
		if err != nil {
			t.Fatal(err)
		}
		replacement := *crl
		replacement.EncryptedCrl, replacement.CrlNumber = []byte("v2"), 11
		if ok, err := s.ReplaceCrl(ctx, &replacement, 10); err != nil || !ok {
			t.Fatalf("ReplaceCrl = %v, %v", ok, err)
		}
		stale := *crl
		stale.EncryptedCrl, stale.CrlNumber = []byte("stale"), 11
		if ok, err := s.ReplaceCrl(ctx, &stale, 10); err != nil || ok {
			t.Fatalf("stale ReplaceCrl = %v, %v", ok, err)
		}
		got, err := s.FindCrl(ctx, pgtx.Primary, ca.ID())
		if err != nil || got == nil || string(got.EncryptedCrl) != "v2" || got.CrlNumber != 11 {
			t.Fatalf("FindCrl = %+v, %v", got, err)
		}
		if byID, err := s.FindCrlByID(ctx, got.ID); err != nil || byID == nil || byID.CaID != ca.ID() {
			t.Fatalf("FindCrlByID = %+v, %v", byID, err)
		}
		if missing, err := s.FindCrlByID(ctx, uuid.New()); err != nil || missing != nil {
			t.Fatalf("FindCrlByID(missing) = %+v, %v", missing, err)
		}
	})

	t.Run("cross-signed certificate is one per CA", func(t *testing.T) {
		fx := newFixture(t)
		ca, _ := s.Create(ctx, NewInternalCA(t, fx.ProjectID, "cross"))
		if got, err := s.FindCrossSigned(ctx, ca.ID()); err != nil || got != nil {
			t.Fatalf("FindCrossSigned before save = %v, %v", got, err)
		}
		first, err := s.SaveCrossSigned(ctx, &models.CrossSignedCert{CaID: ca.ID(), EncryptedCertificate: []byte("a"), EncryptedCertificateChain: []byte{}, Issuer: "CN=x", SerialNumber: "01", PublicKeyFingerprint: "fp", NotBefore: time.Now(), NotAfter: time.Now().Add(time.Hour)})
		if err != nil {
			t.Fatal(err)
		}
		second, err := s.SaveCrossSigned(ctx, &models.CrossSignedCert{CaID: ca.ID(), EncryptedCertificate: []byte("b"), EncryptedCertificateChain: []byte{}, Issuer: "CN=y", SerialNumber: "02", PublicKeyFingerprint: "fp", NotBefore: time.Now(), NotAfter: time.Now().Add(time.Hour)})
		if err != nil || second.ID != first.ID || second.Issuer != "CN=y" {
			t.Fatalf("SaveCrossSigned replace = %+v, %v", second, err)
		}
		if deleted, err := s.DeleteCrossSigned(ctx, ca.ID()); err != nil || deleted == nil || deleted.SerialNumber != "02" {
			t.Fatalf("DeleteCrossSigned = %+v, %v", deleted, err)
		}
		if deleted, _ := s.DeleteCrossSigned(ctx, ca.ID()); deleted != nil {
			t.Fatal("second delete should report nothing deleted")
		}
	})

	t.Run("cross-signed certificates up the CA hierarchy", func(t *testing.T) {
		fx := newFixture(t)
		root, _ := s.Create(ctx, NewInternalCA(t, fx.ProjectID, "h-root"))
		mid, _ := s.Create(ctx, newChildCA(t, fx.ProjectID, "h-mid", root.ID()))
		leaf, _ := s.Create(ctx, newChildCA(t, fx.ProjectID, "h-leaf", mid.ID()))
		other, _ := s.Create(ctx, NewInternalCA(t, fx.ProjectID, "h-other"))
		now := time.Now().UTC().Truncate(time.Second)
		pathLen := 1
		save := func(caID uuid.UUID, fp string, nb, na time.Time, pl *int) {
			if _, err := s.SaveCrossSigned(ctx, &models.CrossSignedCert{CaID: caID, EncryptedCertificate: []byte("c"), EncryptedCertificateChain: []byte{}, Issuer: "CN=old", SerialNumber: "0a", PublicKeyFingerprint: fp, NotBefore: nb, NotAfter: na, MaxPathLength: pl}); err != nil {
				t.Fatal(err)
			}
		}
		save(root.ID(), "fp-root", now.Add(-time.Hour), now.Add(time.Hour), &pathLen)
		save(mid.ID(), "fp-mid", now.Add(time.Hour), now.Add(2*time.Hour), nil)
		save(other.ID(), "fp-other", now.Add(-time.Hour), now.Add(time.Hour), nil)

		valid, err := s.FindValidCrossSignedInHierarchy(ctx, leaf.ID(), []string{"fp-root", "fp-mid", "fp-other"}, now)
		if err != nil || len(valid) != 1 || valid[0].CaID != root.ID() {
			t.Fatalf("FindValidCrossSignedInHierarchy = %+v, %v", valid, err)
		}
		if none, _ := s.FindValidCrossSignedInHierarchy(ctx, leaf.ID(), []string{"fp-unknown"}, now); len(none) != 0 {
			t.Fatalf("unmatched fingerprints found %+v", none)
		}
		unexpired, err := s.LockHierarchyAndFindUnexpiredCrossSigned(ctx, leaf.ID(), now)
		if err != nil || len(unexpired) != 2 {
			t.Fatalf("LockHierarchyAndFindUnexpiredCrossSigned = %+v, %v", unexpired, err)
		}
		for _, u := range unexpired {
			switch u.Cert.CaID {
			case root.ID():
				if u.Depth != 2 || u.CaName != "h-root" || u.Cert.MaxPathLength == nil || *u.Cert.MaxPathLength != 1 {
					t.Fatalf("root entry %+v", u)
				}
			case mid.ID():
				if u.Depth != 1 || u.CaName != "h-mid" {
					t.Fatalf("mid entry %+v", u)
				}
			default:
				t.Fatalf("unexpected entry %+v", u)
			}
		}
		for caID, want := range map[uuid.UUID]int{root.ID(): 2, mid.ID(): 1, leaf.ID(): 0} {
			if got, err := s.FindMaxSubCaDepth(ctx, pgtx.Primary, caID); err != nil || got != want {
				t.Fatalf("FindMaxSubCaDepth(%s) = %d, %v; want %d", caID, got, err, want)
			}
		}
		if err := s.LockCA(ctx, leaf.ID()); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("delete skips protected CAs", func(t *testing.T) {
		fx := newFixture(t)
		protected := NewInternalCA(t, fx.ProjectID, "protected")
		protected.SetDeleteProtection(true)
		p, _ := s.Create(ctx, protected)
		if ok, err := s.DeleteUnprotected(ctx, p.ID()); err != nil || ok {
			t.Fatalf("protected delete = %v, %v", ok, err)
		}
		if still, _ := s.FindByID(ctx, pgtx.Primary, p.ID()); still == nil {
			t.Fatal("protected CA was deleted")
		}
		u, _ := s.Create(ctx, NewInternalCA(t, fx.ProjectID, "unprotected"))
		if err := s.LockProjectDeletes(ctx, fx.ProjectID); err != nil {
			t.Fatal(err)
		}
		if ok, err := s.DeleteUnprotected(ctx, u.ID()); err != nil || !ok {
			t.Fatalf("delete = %v, %v", ok, err)
		}
		if gone, _ := s.FindByID(ctx, pgtx.Primary, u.ID()); gone != nil {
			t.Fatal("CA still present after delete")
		}
	})

	runSigningContract(t, s, newFixture)
}
