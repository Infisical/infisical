package certificatetest

import (
	"bytes"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certificate/models"
	"github.com/infisical/api/internal/domain/certificates/certificate/store"
)

// Fixture is a project in an organization (real rows for Postgres, any IDs for the fake), and a way
// to soft delete a certificate until the store owns that write.
type Fixture struct {
	ProjectID   string
	OrgID       uuid.UUID
	MarkDeleted func(t *testing.T, id uuid.UUID, at time.Time)
	// NewApplication creates a PKI Application in the project.
	NewApplication func(t *testing.T) uuid.UUID
}

func NewCertificate(t *testing.T, projectID, serialNumber string) *models.Certificate {
	t.Helper()
	alt := "a.example.com, b.example.com"
	now := time.Now().UTC().Truncate(time.Millisecond)
	cert, err := models.New(models.Record{
		ProjectID: projectID, SerialNumber: serialNumber, CommonName: "example.com", FriendlyName: "example.com",
		AltNames: &alt, NotBefore: now, NotAfter: now.Add(24 * time.Hour), KeyUsages: []string{"digital_signature"},
	})
	if err != nil {
		t.Fatal(err)
	}
	return cert
}

// RunStoreContract is the behaviour every store.Store must have.
func RunStoreContract(t *testing.T, s store.Store, newFixture func(t *testing.T) Fixture) {
	t.Helper()
	ctx := t.Context()

	t.Run("create then find by id and serial number", func(t *testing.T) {
		fx := newFixture(t)
		serial := uuid.NewString()
		created, err := s.Create(ctx, NewCertificate(t, fx.ProjectID, serial))
		if err != nil {
			t.Fatal(err)
		}
		byID, err := s.FindByID(ctx, created.ID())
		if err != nil || byID == nil || byID.SerialNumber() != serial {
			t.Fatalf("FindByID = %v, %v", byID, err)
		}
		if got := byID.AltNameList(); len(got) != 2 || got[1] != "b.example.com" {
			t.Fatalf("alt names = %v", got)
		}
		bySerial, err := s.FindBySerialNumberInOrg(ctx, fx.OrgID, serial)
		if err != nil || bySerial == nil || bySerial.ID() != created.ID() {
			t.Fatalf("FindBySerialNumberInOrg = %v, %v", bySerial, err)
		}
		details, err := s.FindDetailsBySerialNumberInOrg(ctx, fx.OrgID, serial)
		if err != nil || details == nil || details.Certificate.ID() != created.ID() || details.HasPrivateKey {
			t.Fatalf("FindDetailsBySerialNumberInOrg = %+v, %v", details, err)
		}
	})

	t.Run("missing rows are nil without error", func(t *testing.T) {
		fx := newFixture(t)
		if c, err := s.FindByID(ctx, uuid.New()); c != nil || err != nil {
			t.Fatalf("FindByID = %v, %v", c, err)
		}
		if c, err := s.FindBySerialNumberInOrg(ctx, fx.OrgID, "missing"); c != nil || err != nil {
			t.Fatalf("FindBySerialNumberInOrg = %v, %v", c, err)
		}
		if d, err := s.FindDetailsByID(ctx, uuid.New()); d != nil || err != nil {
			t.Fatalf("FindDetailsByID = %v, %v", d, err)
		}
		if b, err := s.FindBody(ctx, uuid.New()); b != nil || err != nil {
			t.Fatalf("FindBody = %v, %v", b, err)
		}
		if k, err := s.FindEncryptedPrivateKey(ctx, uuid.New()); k != nil || err != nil {
			t.Fatalf("FindEncryptedPrivateKey = %v, %v", k, err)
		}
	})

	t.Run("serial number lookup is scoped to the organization", func(t *testing.T) {
		fx, other := newFixture(t), newFixture(t)
		serial := uuid.NewString()
		if _, err := s.Create(ctx, NewCertificate(t, fx.ProjectID, serial)); err != nil {
			t.Fatal(err)
		}
		if c, err := s.FindBySerialNumberInOrg(ctx, other.OrgID, serial); c != nil || err != nil {
			t.Fatalf("other org FindBySerialNumberInOrg = %v, %v", c, err)
		}
	})

	t.Run("serial number lookup prefers the live row over a deleted one", func(t *testing.T) {
		fx := newFixture(t)
		serial := uuid.NewString()
		old, err := s.Create(ctx, NewCertificate(t, fx.ProjectID, serial))
		if err != nil {
			t.Fatal(err)
		}
		fx.MarkDeleted(t, old.ID(), time.Now())
		live, err := s.Create(ctx, NewCertificate(t, fx.ProjectID, serial))
		if err != nil {
			t.Fatal(err)
		}
		got, err := s.FindBySerialNumberInOrg(ctx, fx.OrgID, serial)
		if err != nil || got == nil || got.ID() != live.ID() {
			t.Fatalf("FindBySerialNumberInOrg = %v, %v; want live %s", got, err, live.ID())
		}
		deleted, err := s.FindByID(ctx, old.ID())
		if err != nil || deleted == nil || !deleted.IsDeleted() {
			t.Fatalf("deleted row = %v, %v", deleted, err)
		}
	})

	t.Run("body, private key and metadata", func(t *testing.T) {
		fx := newFixture(t)
		cert, err := s.Create(ctx, NewCertificate(t, fx.ProjectID, uuid.NewString()))
		if err != nil {
			t.Fatal(err)
		}
		if err := s.CreateBody(ctx, cert.ID(), models.Body{EncryptedCertificate: []byte("cert")}); err != nil {
			t.Fatal(err)
		}
		if err := s.CreateSecret(ctx, cert.ID(), []byte("key")); err != nil {
			t.Fatal(err)
		}
		body, err := s.FindBody(ctx, cert.ID())
		if err != nil || body == nil || !bytes.Equal(body.EncryptedCertificate, []byte("cert")) || body.EncryptedCertificateChain != nil {
			t.Fatalf("FindBody = %+v, %v", body, err)
		}
		key, err := s.FindEncryptedPrivateKey(ctx, cert.ID())
		if err != nil || !bytes.Equal(key, []byte("key")) {
			t.Fatalf("FindEncryptedPrivateKey = %q, %v", key, err)
		}
		details, err := s.FindDetailsByID(ctx, cert.ID())
		if err != nil || details == nil || !details.HasPrivateKey || details.EnrollmentType == nil || *details.EnrollmentType != "api" {
			t.Fatalf("FindDetailsByID = %+v, %v", details, err)
		}
		if meta, err := s.ListMetadata(ctx, cert.ID()); err != nil || len(meta) != 0 {
			t.Fatalf("ListMetadata = %v, %v", meta, err)
		}
	})

	t.Run("latest renewal of the same order", func(t *testing.T) {
		fx := newFixture(t)
		original, err := s.Create(ctx, NewCertificate(t, fx.ProjectID, uuid.NewString()))
		if err != nil {
			t.Fatal(err)
		}
		if got, err := s.FindLatestRenewalOf(ctx, original); got != nil || err != nil {
			t.Fatalf("no renewal yet: %v, %v", got, err)
		}
		rec := NewCertificate(t, fx.ProjectID, uuid.NewString()).Record()
		rec.OrderID = original.Record().OrderID
		renewal, err := models.New(rec)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := s.Create(ctx, renewal); err != nil {
			t.Fatal(err)
		}
		got, err := s.FindLatestRenewalOf(ctx, original)
		if err != nil || got == nil || *got != renewal.ID() {
			t.Fatalf("FindLatestRenewalOf = %v, %v; want %s", got, err, renewal.ID())
		}
		if r, err := s.FindRequester(ctx, original.ID()); r != nil || err != nil {
			t.Fatalf("FindRequester = %+v, %v", r, err)
		}
	})
	t.Run("soft delete stamps attribution once and removes key material", func(t *testing.T) {
		fx := newFixture(t)
		cert, err := s.Create(ctx, NewCertificate(t, fx.ProjectID, uuid.NewString()))
		if err != nil {
			t.Fatal(err)
		}
		if err := s.CreateBody(ctx, cert.ID(), models.Body{EncryptedCertificate: []byte("cert")}); err != nil {
			t.Fatal(err)
		}
		if err := s.CreateSecret(ctx, cert.ID(), []byte("key")); err != nil {
			t.Fatal(err)
		}
		if err := s.LockSerialNumber(ctx, cert.SerialNumber()); err != nil {
			t.Fatal(err)
		}
		if locked, err := s.FindByIDForUpdate(ctx, cert.ID()); err != nil || locked == nil {
			t.Fatalf("FindByIDForUpdate = %v, %v", locked, err)
		}
		if used, err := s.IsUsedBySigner(ctx, cert.ID()); err != nil || used {
			t.Fatalf("IsUsedBySigner = %v, %v", used, err)
		}
		actorID, name := uuid.New(), "Jane Doe"
		change := models.NewChange("user", &actorID, &name, models.ViaAPI)
		deleted, syncIDs, err := s.SoftDelete(ctx, cert.ID(), change)
		if err != nil || deleted == nil || len(syncIDs) != 0 {
			t.Fatalf("SoftDelete = %v, %v, %v", deleted, syncIDs, err)
		}
		rec := deleted.Record()
		if rec.DeletedAt == nil || *rec.DeletedByActorID != actorID || *rec.DeletedByActorName != name || *rec.DeletedVia != "api" {
			t.Fatalf("attribution = %+v", rec)
		}
		if body, err := s.FindBody(ctx, cert.ID()); body != nil || err != nil {
			t.Fatalf("FindBody after delete = %+v, %v", body, err)
		}
		if key, err := s.FindEncryptedPrivateKey(ctx, cert.ID()); key != nil || err != nil {
			t.Fatalf("FindEncryptedPrivateKey after delete = %q, %v", key, err)
		}
		if again, _, err := s.SoftDelete(ctx, cert.ID(), change); again != nil || err != nil {
			t.Fatalf("second SoftDelete = %v, %v", again, err)
		}
		if missing, _, err := s.SoftDelete(ctx, uuid.New(), change); missing != nil || err != nil {
			t.Fatalf("SoftDelete of a missing row = %v, %v", missing, err)
		}
	})

	t.Run("renewal days and metadata replace what was stored", func(t *testing.T) {
		fx := newFixture(t)
		cert, err := s.Create(ctx, NewCertificate(t, fx.ProjectID, uuid.NewString()))
		if err != nil {
			t.Fatal(err)
		}
		days := 7
		if err := s.SetRenewBeforeDays(ctx, cert.ID(), &days); err != nil {
			t.Fatal(err)
		}
		shared, err := s.FindByIDForShare(ctx, cert.ID())
		if err != nil || shared == nil || shared.Record().RenewBeforeDays == nil || *shared.Record().RenewBeforeDays != 7 {
			t.Fatalf("FindByIDForShare = %v, %v", shared, err)
		}
		if err := s.ReplaceMetadata(ctx, cert.ID(), fx.OrgID, []models.MetadataEntry{{Key: "a", Value: "1"}, {Key: "b", Value: "2"}}); err != nil {
			t.Fatal(err)
		}
		if err := s.ReplaceMetadata(ctx, cert.ID(), fx.OrgID, []models.MetadataEntry{{Key: "c", Value: "3"}}); err != nil {
			t.Fatal(err)
		}
		meta, err := s.ListMetadata(ctx, cert.ID())
		if err != nil || len(meta) != 1 || meta[0].Key != "c" || meta[0].Value != "3" {
			t.Fatalf("ListMetadata = %v, %v", meta, err)
		}
	})
	t.Run("assigning an application and counting its live certificates", func(t *testing.T) {
		fx := newFixture(t)
		if fx.NewApplication == nil {
			t.Skip("fixture has no applications")
		}
		appID := fx.NewApplication(t)
		cert, err := s.Create(ctx, NewCertificate(t, fx.ProjectID, uuid.NewString()))
		if err != nil {
			t.Fatal(err)
		}
		if n, err := s.CountLiveInApplication(ctx, fx.ProjectID, appID); err != nil || n != 0 {
			t.Fatalf("CountLiveInApplication before = %d, %v", n, err)
		}
		assigned, err := s.AssignApplication(ctx, cert.ID(), appID)
		if err != nil || assigned == nil || assigned.ApplicationID() == nil || *assigned.ApplicationID() != appID {
			t.Fatalf("AssignApplication = %v, %v", assigned, err)
		}
		if n, err := s.CountLiveInApplication(ctx, fx.ProjectID, appID); err != nil || n != 1 {
			t.Fatalf("CountLiveInApplication after = %d, %v", n, err)
		}
	})
}
