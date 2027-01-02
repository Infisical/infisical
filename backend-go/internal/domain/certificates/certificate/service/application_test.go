package service

import (
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certificate/models"
)

func (h *harness) addApplication(projectID string) uuid.UUID {
	id := uuid.New()
	h.apps.apps[id] = Application{ID: id, Name: "payments", ProjectID: projectID}
	return id
}

func TestAssignToApplication(t *testing.T) {
	h := newHarness(t)
	cert := h.addCert(t, nil)
	appID := h.addApplication(h.projectID)

	assigned, err := h.svc.AssignToApplication(t.Context(), h.actor, cert.ID(), appID)
	if err != nil {
		t.Fatal(err)
	}
	if got := assigned.Certificate.ApplicationID(); got == nil || *got != appID || assigned.Application.Name != "payments" {
		t.Fatalf("assigned = %+v", assigned)
	}
	if len(h.syncs.reconciled) != 1 || h.syncs.reconciled[0] != cert.ID() {
		t.Fatalf("reconciled = %v", h.syncs.reconciled)
	}
}

func TestAssignToApplication_Rejections(t *testing.T) {
	one := 1
	cases := map[string]struct {
		setup   func(h *harness, cert *models.Certificate) (uuid.UUID, uuid.UUID)
		status  int
		message string
	}{
		"certificate not found": {func(h *harness, _ *models.Certificate) (uuid.UUID, uuid.UUID) {
			return uuid.New(), h.addApplication(h.projectID)
		}, 404, "Certificate with ID"},
		"application missing": {func(_ *harness, cert *models.Certificate) (uuid.UUID, uuid.UUID) {
			return cert.ID(), uuid.New()
		}, 404, "Application with ID"},
		"application in another project": {func(h *harness, cert *models.Certificate) (uuid.UUID, uuid.UUID) {
			return cert.ID(), h.addApplication(uuid.NewString())
		}, 404, "not found in this organization"},
		"not a project admin": {func(h *harness, cert *models.Certificate) (uuid.UUID, uuid.UUID) {
			h.permission.denied["admin"] = true
			return cert.ID(), h.addApplication(h.projectID)
		}, 403, "Only project admins"},
		"application full": {func(h *harness, cert *models.Certificate) (uuid.UUID, uuid.UUID) {
			appID := h.addApplication(h.projectID)
			h.addCert(t, func(r *models.Record) { r.ApplicationID = &appID })
			h.limits.max = &one
			return cert.ID(), appID
		}, 400, "maximum of 1"},
		"deleted": {func(h *harness, cert *models.Certificate) (uuid.UUID, uuid.UUID) {
			h.store.MarkDeleted(cert.ID(), time.Now())
			return cert.ID(), h.addApplication(h.projectID)
		}, 400, "was deleted on"},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			h := newHarness(t)
			cert := h.addCert(t, nil)
			certID, appID := tc.setup(h, cert)
			_, err := h.svc.AssignToApplication(t.Context(), h.actor, certID, appID)
			if statusOf(err) != tc.status || !strings.Contains(err.Error(), tc.message) {
				t.Fatalf("err = %v, want %d containing %q", err, tc.status, tc.message)
			}
			if after, _ := h.store.FindByID(t.Context(), cert.ID()); after.ApplicationID() != nil {
				t.Fatal("rejected assignment changed the certificate")
			}
		})
	}
}

func TestAssignToApplication_AlreadyAssigned(t *testing.T) {
	h := newHarness(t)
	first := h.addApplication(h.projectID)
	cert := h.addCert(t, func(r *models.Record) { r.ApplicationID = &first })
	_, err := h.svc.AssignToApplication(t.Context(), h.actor, cert.ID(), h.addApplication(h.projectID))
	if statusOf(err) != 400 || !strings.Contains(err.Error(), "cannot be moved") {
		t.Fatalf("err = %v", err)
	}
	if after, _ := h.store.FindByID(t.Context(), cert.ID()); *after.ApplicationID() != first {
		t.Fatal("binding moved")
	}
}
