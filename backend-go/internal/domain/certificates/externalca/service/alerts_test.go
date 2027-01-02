package service_test

import (
	"context"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/externalca/models"
	"github.com/infisical/api/internal/domain/certificates/externalca/service"
)

func TestDeleteRemovesAlertsLeftWithoutACA(t *testing.T) {
	h := newHarness(t)
	deleted := h.createACME(t, "deleted")
	kept := h.createACME(t, "kept")
	gone := uuid.NewString()

	onlyThis := h.store.SeedAlert(projectID, strings.ToUpper(deleted.ID().String()))
	withDeadCA := h.store.SeedAlert(projectID, deleted.ID().String(), gone, "not-a-uuid")
	withLiveCA := h.store.SeedAlert(projectID, deleted.ID().String(), kept.ID().String())
	unrelated := h.store.SeedAlert(projectID, kept.ID().String())
	otherProject := h.store.SeedAlert("other-project", deleted.ID().String())

	if _, err := h.svc.Delete(context.Background(), h.actor, models.TypeACME, deleted.ID()); err != nil {
		t.Fatal(err)
	}
	for name, c := range map[string]struct {
		id   uuid.UUID
		kept bool
	}{
		"names only the CA":           {onlyThis, false},
		"names the CA and a dead one": {withDeadCA, false},
		"names another live CA":       {withLiveCA, true},
		"does not name the CA":        {unrelated, true},
		"in another project":          {otherProject, true},
	} {
		if h.store.HasAlert(c.id) != c.kept {
			t.Errorf("alert that %s: kept=%t, want %t", name, !c.kept, c.kept)
		}
	}
}

func TestRefusedDeleteKeepsAlerts(t *testing.T) {
	h := newHarness(t)
	ca := h.createACME(t, "protected")
	alert := h.store.SeedAlert(projectID, ca.ID().String())
	on := true
	if _, err := h.svc.Update(context.Background(), h.actor, &service.UpdateInput{ID: ca.ID(), Type: models.TypeACME, Changes: models.Changes{HasDeleteProtection: &on}}); err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.Delete(context.Background(), h.actor, models.TypeACME, ca.ID()); err == nil {
		t.Fatal("deleted a protected CA")
	}
	if !h.store.HasAlert(alert) {
		t.Fatal("refused delete removed the CA's alert")
	}
}
