package externalcatest

import (
	"errors"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/externalca/models"
	"github.com/infisical/api/internal/domain/certificates/externalca/store"
)

// NewACME builds an ACME CA in the project for store tests.
func NewACME(t *testing.T, projectID, name string) *models.CertificateAuthority {
	t.Helper()
	dns := uuid.New()
	kid := "kid"
	cfg := models.ACMEConfig{DNSAppConnectionID: dns, DNSProvider: models.DNSRoute53, HostedZoneID: "Z1",
		DirectoryURL: "https://acme.example.com/directory", AccountEmail: "a@example.com", EABKid: &kid}
	ca, err := models.New(projectID, name, models.StatusActive, false, models.TypeACME, models.Connection{DNS: &dns}, cfg.Stored())
	if err != nil {
		t.Fatal(err)
	}
	return ca
}

// Fixtures stand in for the tables other domains own.
type Fixtures struct {
	// NewProject returns a fresh project id.
	NewProject func(t *testing.T) string
	// SeedAlert stores a CA alert of the project whose condition names caIDs and returns its id.
	SeedAlert func(t *testing.T, projectID string, caIDs ...string) uuid.UUID
	// AlertExists reports whether the alert is still stored.
	AlertExists func(t *testing.T, id uuid.UUID) bool
}

// RunStoreContract checks the behavior every Store must share. App connection ids are left unset because
// Postgres enforces their foreign keys.
func RunStoreContract(t *testing.T, s store.Store, fx Fixtures) {
	t.Helper()
	ctx := t.Context()
	newProject := fx.NewProject
	withoutConnections := func(ca *models.CertificateAuthority) *models.CertificateAuthority {
		ca.Reconfigure(models.Connection{}, ca.Configuration())
		return ca
	}

	t.Run("create then find and list", func(t *testing.T) {
		project := newProject(t)
		ca := withoutConnections(NewACME(t, project, "acme-one"))
		if err := s.Create(ctx, ca); err != nil {
			t.Fatal(err)
		}
		found, err := s.FindByID(ctx, ca.ID(), true)
		if err != nil || found == nil {
			t.Fatalf("FindByID: %v %v", found, err)
		}
		rec := found.Record()
		if rec.Name != "acme-one" || rec.Type != models.TypeACME || rec.Status != models.StatusActive || rec.CreatedAt.IsZero() ||
			rec.Configuration["directoryUrl"] != "https://acme.example.com/directory" || rec.EnableDirectIssuance {
			t.Fatalf("unexpected record: %+v", rec)
		}
		listed, err := s.ListByProject(ctx, project, models.TypeACME)
		if err != nil || len(listed) != 1 || listed[0].ID() != ca.ID() {
			t.Fatalf("ListByProject: %v %v", listed, err)
		}
		other, err := s.ListByProject(ctx, project, models.TypeAzureADCS)
		if err != nil || len(other) != 0 {
			t.Fatalf("ListByProject other type: %v %v", other, err)
		}
	})

	t.Run("find by name", func(t *testing.T) {
		project := newProject(t)
		ca := withoutConnections(NewACME(t, project, "acme-named"))
		if err := s.Create(ctx, ca); err != nil {
			t.Fatal(err)
		}
		for _, primary := range []bool{false, true} {
			m, err := s.FindByName(ctx, project, "acme-named", primary)
			if err != nil || m == nil || m.ID != ca.ID() || !m.External {
				t.Fatalf("FindByName: %+v %v", m, err)
			}
		}
		if m, err := s.FindByName(ctx, project, "other", false); err != nil || m != nil {
			t.Fatalf("FindByName other name: %+v %v", m, err)
		}
		if m, err := s.FindByName(ctx, newProject(t), "acme-named", false); err != nil || m != nil {
			t.Fatalf("FindByName other project: %+v %v", m, err)
		}
	})

	t.Run("missing id finds nothing", func(t *testing.T) {
		found, err := s.FindByID(ctx, uuid.New(), false)
		if err != nil || found != nil {
			t.Fatalf("FindByID missing: %v %v", found, err)
		}
	})

	t.Run("duplicate name in a project is refused", func(t *testing.T) {
		project := newProject(t)
		if err := s.Create(ctx, withoutConnections(NewACME(t, project, "dup"))); err != nil {
			t.Fatal(err)
		}
		if err := s.Create(ctx, withoutConnections(NewACME(t, project, "dup"))); !errors.Is(err, store.ErrDuplicateName) {
			t.Fatalf("want ErrDuplicateName, got %v", err)
		}
	})

	t.Run("update writes both rows", func(t *testing.T) {
		project := newProject(t)
		ca := withoutConnections(NewACME(t, project, "before"))
		if err := s.Create(ctx, ca); err != nil {
			t.Fatal(err)
		}
		name, status, protect := "after", models.StatusDisabled, true
		if err := ca.Apply(models.Changes{Name: &name, Status: &status, HasDeleteProtection: &protect}); err != nil {
			t.Fatal(err)
		}
		ca.Reconfigure(models.Connection{}, map[string]any{"directoryUrl": "https://other.example.com"})
		if err := s.Update(ctx, ca); err != nil {
			t.Fatal(err)
		}
		found, err := s.FindByID(ctx, ca.ID(), true)
		if err != nil || found == nil {
			t.Fatal(err)
		}
		rec := found.Record()
		if rec.Name != "after" || rec.Status != models.StatusDisabled || !rec.HasDeleteProtection ||
			rec.Configuration["directoryUrl"] != "https://other.example.com" {
			t.Fatalf("unexpected record after update: %+v", rec)
		}
	})

	t.Run("delete skips protected CAs", func(t *testing.T) {
		project := newProject(t)
		ca := withoutConnections(NewACME(t, project, "protected"))
		if err := s.Create(ctx, ca); err != nil {
			t.Fatal(err)
		}
		protect := true
		if err := ca.Apply(models.Changes{HasDeleteProtection: &protect}); err != nil {
			t.Fatal(err)
		}
		if err := s.Update(ctx, ca); err != nil {
			t.Fatal(err)
		}
		deleted, err := s.DeleteUnprotected(ctx, ca.ID())
		if err != nil || deleted {
			t.Fatalf("protected delete: %v %v", deleted, err)
		}
		protect = false
		if err := ca.Apply(models.Changes{HasDeleteProtection: &protect}); err != nil {
			t.Fatal(err)
		}
		if err := s.Update(ctx, ca); err != nil {
			t.Fatal(err)
		}
		if deleted, err = s.DeleteUnprotected(ctx, ca.ID()); err != nil || !deleted {
			t.Fatalf("delete: %v %v", deleted, err)
		}
		if found, err := s.FindByID(ctx, ca.ID(), true); err != nil || found != nil {
			t.Fatalf("CA still present after delete: %v", err)
		}
	})

	t.Run("count, profiles and grants", func(t *testing.T) {
		project := newProject(t)
		before, err := s.CountCAs(ctx, nil)
		if err != nil {
			t.Fatal(err)
		}
		ca := withoutConnections(NewACME(t, project, "counted"))
		if err := s.Create(ctx, ca); err != nil {
			t.Fatal(err)
		}
		after, err := s.CountCAs(ctx, nil)
		if err != nil || after != before+1 {
			t.Fatalf("CountCAs: %d -> %d (%v)", before, after, err)
		}
		if names, err := s.ProfileNamesUsing(ctx, ca.ID()); err != nil || len(names) != 0 {
			t.Fatalf("ProfileNamesUsing: %v %v", names, err)
		}
		if err := s.GrantAdmin(ctx, store.Grant{ProjectID: project, CAID: ca.ID()}); err != nil {
			t.Fatal(err)
		}
		if err := s.DeleteGrants(ctx, uuid.New(), project, ca.ID()); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("CA alerts: list, live CAs and delete", func(t *testing.T) {
		project := newProject(t)
		live := withoutConnections(NewACME(t, project, "alerted"))
		if err := s.Create(ctx, live); err != nil {
			t.Fatal(err)
		}
		gone := uuid.New()
		upper := strings.ToUpper(live.ID().String())
		first := fx.SeedAlert(t, project, upper, gone.String())
		second := fx.SeedAlert(t, project, "not-a-uuid")
		other := fx.SeedAlert(t, newProject(t), live.ID().String())

		alerts, err := s.ListCAAlertsForUpdate(ctx, project)
		if err != nil || len(alerts) != 2 {
			t.Fatalf("ListCAAlertsForUpdate: %v %v", alerts, err)
		}
		for _, a := range alerts {
			if a.ID == first && (len(a.CAIDs) != 2 || a.CAIDs[0] != live.ID().String()) {
				t.Fatalf("caIds not read lowercased: %v", a.CAIDs)
			}
		}
		ids, err := s.LiveCAIDs(ctx, project, []uuid.UUID{live.ID(), gone})
		if err != nil || len(ids) != 1 || ids[0] != live.ID() {
			t.Fatalf("LiveCAIDs: %v %v", ids, err)
		}
		if ids, err := s.LiveCAIDs(ctx, newProject(t), []uuid.UUID{live.ID()}); err != nil || len(ids) != 0 {
			t.Fatalf("LiveCAIDs other project: %v %v", ids, err)
		}
		if err := s.DeleteAlerts(ctx, []uuid.UUID{first}); err != nil {
			t.Fatal(err)
		}
		if fx.AlertExists(t, first) || !fx.AlertExists(t, second) || !fx.AlertExists(t, other) {
			t.Fatal("DeleteAlerts removed the wrong alerts")
		}
	})
}
