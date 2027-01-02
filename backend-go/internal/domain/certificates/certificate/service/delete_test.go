package service

import (
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certificate/models"
	"github.com/infisical/api/internal/platform/auth"
)

func TestDelete_StampsAttributionAndRemovesMaterial(t *testing.T) {
	h := newHarness(t)
	h.actor.UserAgentType = "cli"
	cert := h.addCert(t, nil)
	syncID := uuid.New()
	h.store.LinkToSync(cert.ID(), syncID)

	deleted, err := h.svc.Delete(t.Context(), h.actor, Lookup{SerialNumber: cert.SerialNumber()})
	if err != nil {
		t.Fatal(err)
	}
	rec := deleted.Certificate.Record()
	if rec.DeletedAt == nil || *rec.DeletedByActorType != string(auth.ActorTypeUser) || *rec.DeletedByActorID != h.actor.ActorID || *rec.DeletedVia != "cli" {
		t.Fatalf("attribution = %+v", rec)
	}
	if deleted.StatusAtDeletion != models.StatusActive {
		t.Fatalf("status at deletion = %s", deleted.StatusAtDeletion)
	}
	if h.store.HasMaterial(cert.ID()) {
		t.Fatal("body or private key kept")
	}
	if len(h.syncs.unlinked) != 1 || h.syncs.unlinked[0] != syncID {
		t.Fatalf("syncs told = %v", h.syncs.unlinked)
	}
}

func TestDelete_Rejections(t *testing.T) {
	cases := map[string]struct {
		setup   func(h *harness, cert *models.Certificate) Lookup
		status  int
		message string
	}{
		"not found": {func(*harness, *models.Certificate) Lookup { id := uuid.New(); return Lookup{ID: &id} }, 404, "not found"},
		"other organization": {func(h *harness, cert *models.Certificate) Lookup {
			h.actor.OrgID = uuid.New()
			id := cert.ID()
			return Lookup{ID: &id}
		}, 404, "not found"},
		"permission denied": {func(h *harness, cert *models.Certificate) Lookup {
			h.permission.denied[ActionDelete] = true
			id := cert.ID()
			return Lookup{ID: &id}
		}, 403, "delete"},
		"used by a signer": {func(h *harness, cert *models.Certificate) Lookup {
			h.store.UseForSigner(cert.ID())
			id := cert.ID()
			return Lookup{ID: &id}
		}, 400, "code signing signer"},
		"in an application": {func(h *harness, _ *models.Certificate) Lookup {
			appCert := h.addCert(t, func(r *models.Record) { app := uuid.New(); r.ApplicationID = &app })
			id := appCert.ID()
			return Lookup{ID: &id}
		}, 501, "Application"},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			h := newHarness(t)
			cert := h.addCert(t, nil)
			lookup := tc.setup(h, cert)
			_, err := h.svc.Delete(t.Context(), h.actor, lookup)
			if statusOf(err) != tc.status || !strings.Contains(err.Error(), tc.message) {
				t.Fatalf("err = %v, want %d containing %q", err, tc.status, tc.message)
			}
			after, _ := h.store.FindByID(t.Context(), cert.ID())
			if after.IsDeleted() || !h.store.HasMaterial(cert.ID()) {
				t.Fatal("rejected delete changed the certificate")
			}
		})
	}
}

func TestDelete_AlreadyDeleted(t *testing.T) {
	h := newHarness(t)
	cert := h.addCert(t, nil)
	at := time.Date(2026, 2, 3, 4, 5, 6, 0, time.UTC)
	h.store.MarkDeleted(cert.ID(), at)
	id := cert.ID()
	_, err := h.svc.Delete(t.Context(), h.actor, Lookup{ID: &id})
	if statusOf(err) != 400 || !strings.Contains(err.Error(), "was already deleted on 2026-02-03T04:05:06.000Z.") {
		t.Fatalf("err = %v", err)
	}
}
