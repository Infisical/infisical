package service

import (
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certificate/models"
)

func TestSearch_HidesDeletedAndPages(t *testing.T) {
	h := newHarness(t)
	first := h.addCert(t, func(r *models.Record) { r.CommonName = "a.example.com" })
	h.addCert(t, func(r *models.Record) { r.CommonName = "b.example.com" })
	deleted := h.addCert(t, nil)
	h.store.MarkDeleted(deleted.ID(), time.Now())

	res, err := h.svc.Search(t.Context(), h.actor, SearchInput{ProjectID: h.projectID, Limit: 1, SortBy: "commonName", SortOrder: "asc"})
	if err != nil {
		t.Fatal(err)
	}
	if res.TotalCount != 2 || len(res.Certificates) != 1 || res.Certificates[0].Certificate.ID() != first.ID() {
		t.Fatalf("got %d of %d: %+v", len(res.Certificates), res.TotalCount, res.Certificates)
	}

	res, err = h.svc.Search(t.Context(), h.actor, SearchInput{ProjectID: h.projectID, Statuses: []models.Status{models.StatusDeleted}})
	if err != nil || res.TotalCount != 1 || res.Certificates[0].Certificate.CurrentStatus(res.StatusAt) != models.StatusDeleted {
		t.Fatalf("deleted filter: %+v, %v", res, err)
	}
}

func TestSearch_Rejections(t *testing.T) {
	h := newHarness(t)
	if _, err := h.svc.Search(t.Context(), h.actor, SearchInput{}); statusOf(err) != 404 {
		t.Fatalf("no project: %v", err)
	}
	h.permission.denied[ActionRead] = true
	if _, err := h.svc.Search(t.Context(), h.actor, SearchInput{ProjectID: h.projectID}); statusOf(err) != 403 {
		t.Fatalf("denied: %v", err)
	}
	h.apps.allow = true
	if _, err := h.svc.Search(t.Context(), h.actor, SearchInput{ProjectID: h.projectID, ApplicationIDs: []uuid.UUID{uuid.New()}}); err != nil {
		t.Fatalf("a role in every filtered Application should allow the search: %v", err)
	}
}

func TestCurrentStatus(t *testing.T) {
	now := time.Now()
	renewedBy := uuid.New()
	cases := map[models.Status]models.Record{
		models.StatusActive:  {NotAfter: now.Add(time.Hour)},
		models.StatusExpired: {NotAfter: now},
		models.StatusRevoked: {NotAfter: now, Status: models.StatusRevoked},
		models.StatusRenewed: {NotAfter: now.Add(time.Hour), RenewedByCertificateID: &renewedBy},
		models.StatusDeleted: {NotAfter: now.Add(time.Hour), Status: models.StatusRevoked, DeletedAt: &now},
	}
	for want, rec := range cases {
		if got := models.Restore(rec).CurrentStatus(now); got != want {
			t.Errorf("%+v: got %s, want %s", rec, got, want)
		}
	}
}

func TestUpdateMetadata(t *testing.T) {
	h := newHarness(t)
	cert := h.addCert(t, nil)
	h.store.AddMetadata(cert.ID(), "team", "old")

	entries := []models.MetadataEntry{{Key: "team", Value: "payments"}, {Key: "env", Value: "prod"}}
	changed, got, err := h.svc.UpdateMetadata(t.Context(), h.actor, cert.ID(), entries)
	if err != nil || changed.Certificate.ID() != cert.ID() || len(got) != 2 {
		t.Fatalf("update: %v, %v", got, err)
	}
	stored, _ := h.store.ListMetadata(t.Context(), cert.ID())
	if len(stored) != 2 || stored[0].Value != "payments" {
		t.Fatalf("stored %v", stored)
	}

	_, got, err = h.svc.UpdateMetadata(t.Context(), h.actor, cert.ID(), nil)
	if err != nil || len(got) != 0 {
		t.Fatalf("no metadata should change nothing: %v, %v", got, err)
	}
	if stored, _ := h.store.ListMetadata(t.Context(), cert.ID()); len(stored) != 2 {
		t.Fatalf("nil metadata changed the stored list: %v", stored)
	}
}

func TestUpdateMetadata_RejectionsLeaveMetadata(t *testing.T) {
	h := newHarness(t)
	cert := h.addCert(t, nil)
	h.store.AddMetadata(cert.ID(), "team", "old")
	entries := []models.MetadataEntry{{Key: "team", Value: "new"}}
	assertUnchanged := func(t *testing.T) {
		t.Helper()
		if stored, _ := h.store.ListMetadata(t.Context(), cert.ID()); len(stored) != 1 || stored[0].Value != "old" {
			t.Fatalf("metadata changed: %v", stored)
		}
	}

	other := *h.actor
	other.OrgID = uuid.New()
	if _, _, err := h.svc.UpdateMetadata(t.Context(), &other, cert.ID(), entries); statusOf(err) != 404 {
		t.Fatalf("other org: %v", err)
	}
	assertUnchanged(t)

	h.permission.denied[ActionEdit] = true
	if _, _, err := h.svc.UpdateMetadata(t.Context(), h.actor, cert.ID(), entries); statusOf(err) != 403 {
		t.Fatalf("denied edit: %v", err)
	}
	assertUnchanged(t)
	delete(h.permission.denied, ActionEdit)

	h.store.MarkDeleted(cert.ID(), time.Now())
	_, _, err := h.svc.UpdateMetadata(t.Context(), h.actor, cert.ID(), entries)
	if statusOf(err) != 400 || !strings.Contains(err.Error(), "It can no longer be renewed or changed.") {
		t.Fatalf("deleted: %v", err)
	}
	assertUnchanged(t)
}

func TestUpdateMetadata_ApplicationCertificateReconcilesSyncs(t *testing.T) {
	h := newHarness(t)
	appID := uuid.New()
	cert := h.addCert(t, func(r *models.Record) { r.ApplicationID = &appID })

	if _, _, err := h.svc.UpdateMetadata(t.Context(), h.actor, cert.ID(), []models.MetadataEntry{{Key: "k", Value: "v"}}); statusOf(err) != 403 {
		t.Fatalf("an Application certificate without an Application role: %v", err)
	}
	h.apps.allow = true
	if _, _, err := h.svc.UpdateMetadata(t.Context(), h.actor, cert.ID(), []models.MetadataEntry{{Key: "k", Value: "v"}}); err != nil {
		t.Fatal(err)
	}
	if len(h.syncs.reconciled) != 1 || h.syncs.reconciled[0] != cert.ID() {
		t.Fatalf("reconciled %v", h.syncs.reconciled)
	}
}

func renewable(r *models.Record) {
	profileID := uuid.New()
	r.ProfileID = &profileID
	r.NotBefore = time.Now().Add(-time.Hour)
	r.NotAfter = time.Now().Add(90 * 24 * time.Hour)
}

func TestEnableAutoRenewal(t *testing.T) {
	h := newHarness(t)
	cert := h.addCert(t, renewable)
	if _, err := h.svc.EnableAutoRenewal(t.Context(), h.actor, cert.ID(), 7); err != nil {
		t.Fatal(err)
	}
	got, _ := h.store.FindByID(t.Context(), cert.ID())
	if d := got.Record().RenewBeforeDays; d == nil || *d != 7 {
		t.Fatalf("renewBeforeDays = %v", d)
	}
	if _, err := h.svc.DisableAutoRenewal(t.Context(), h.actor, cert.ID()); err != nil {
		t.Fatal(err)
	}
	got, _ = h.store.FindByID(t.Context(), cert.ID())
	if got.Record().RenewBeforeDays != nil {
		t.Fatal("auto-renewal still on")
	}
}

func TestEnableAutoRenewal_Rejections(t *testing.T) {
	est := "est"
	renewedBy := uuid.New()
	cases := []struct {
		name    string
		mutate  func(*models.Record)
		setup   func(h *harness, id uuid.UUID)
		days    int
		status  int
		message string
	}{
		{"no profile", func(r *models.Record) { renewable(r); r.ProfileID = nil }, nil, 7, 400, "certificate was not issued from a profile"},
		{"est client", renewable, func(h *harness, id uuid.UUID) { h.store.SetRequester(id, models.Requester{EnrollmentType: &est}) }, 7, 403, "EST certificates cannot be auto-renewed"},
		{"no key material", renewable, func(h *harness, id uuid.UUID) { h.store.DropSecret(id) }, 7, 403, "Infisical holds neither its private key"},
		{"revoked", func(r *models.Record) { renewable(r); r.Status = models.StatusRevoked }, nil, 7, 400, "certificate status is revoked, must be active"},
		{"renewed", func(r *models.Record) { renewable(r); r.RenewedByCertificateID = &renewedBy }, nil, 7, 400, "already been renewed"},
		{"threshold exceeds validity", renewable, nil, 91, 400, "renewal threshold exceeds certificate validity period"},
		{"renewal in the past", func(r *models.Record) { renewable(r); r.NotAfter = time.Now().Add(5 * 24 * time.Hour) }, nil, 5, 400, "renewal would be triggered immediately or in the past"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := newHarness(t)
			cert := h.addCert(t, tc.mutate)
			if tc.setup != nil {
				tc.setup(h, cert.ID())
			}
			_, err := h.svc.EnableAutoRenewal(t.Context(), h.actor, cert.ID(), tc.days)
			if statusOf(err) != tc.status || !strings.Contains(err.Error(), tc.message) {
				t.Fatalf("got %v, want %d %q", err, tc.status, tc.message)
			}
			got, _ := h.store.FindByID(t.Context(), cert.ID())
			if got.Record().RenewBeforeDays != nil {
				t.Fatal("a refused change was stored")
			}
		})
	}
}
