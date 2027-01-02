package accounttemplatetest

import (
	"encoding/json"
	"errors"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/accounttemplate/models"
	"github.com/infisical/api/internal/domain/pam/accounttemplate/store"
	"github.com/infisical/api/internal/domain/pam/accounttype"
)

// NewTemplate builds a valid template for tests.
func NewTemplate(t *testing.T, projectID, name string, typ accounttype.Type) *models.Template {
	t.Helper()
	tpl, err := models.New(&models.NewInput{ProjectID: projectID, Name: name, Type: typ, Policies: json.RawMessage(`{"a":1}`)})
	if err != nil {
		t.Fatal(err)
	}
	return tpl
}

// RunStoreContract is the behavior every store.Store must have. newProject returns the ID of a PAM
// project the store can attach templates to (a real row for Postgres, any unique string for the fake).
func RunStoreContract(t *testing.T, s store.Store, newProject func(t *testing.T) string) {
	t.Helper()
	ctx := t.Context()

	t.Run("create then find, with seeded settings", func(t *testing.T) {
		project := newProject(t)
		created, err := s.Create(ctx, NewTemplate(t, project, "db-admins", accounttype.Postgres))
		if err != nil {
			t.Fatal(err)
		}
		found, err := s.FindByID(ctx, created.ID())
		if err != nil || found == nil {
			t.Fatalf("FindByID: %v %v", found, err)
		}
		rec := found.Record()
		if rec.Name != "db-admins" || rec.Type != accounttype.Postgres || rec.CreatedAt.IsZero() {
			t.Fatalf("unexpected record %+v", rec)
		}
		hb := found.Settings().Heartbeat
		if hb == nil || !hb.Enabled || *hb.IntervalSeconds != models.DefaultHeartbeatSeconds {
			t.Fatalf("heartbeat not seeded: %s", rec.Settings)
		}
		var policies map[string]int
		if err := json.Unmarshal(rec.Policies, &policies); err != nil || policies["a"] != 1 {
			t.Fatalf("policies not stored: %s", rec.Policies)
		}
	})

	t.Run("missing rows are nil without error", func(t *testing.T) {
		if got, err := s.FindByID(ctx, uuid.New()); got != nil || err != nil {
			t.Fatalf("FindByID: %v %v", got, err)
		}
		if got, err := s.Delete(ctx, uuid.New()); got != nil || err != nil {
			t.Fatalf("Delete: %v %v", got, err)
		}
	})

	t.Run("duplicate name in a project is ErrNameTaken", func(t *testing.T) {
		project := newProject(t)
		if _, err := s.Create(ctx, NewTemplate(t, project, "dup", accounttype.SSH)); err != nil {
			t.Fatal(err)
		}
		if _, err := s.Create(ctx, NewTemplate(t, project, "dup", accounttype.SSH)); !errors.Is(err, store.ErrNameTaken) {
			t.Fatalf("want ErrNameTaken, got %v", err)
		}
		other := newProject(t)
		if _, err := s.Create(ctx, NewTemplate(t, other, "dup", accounttype.SSH)); err != nil {
			t.Fatalf("same name in another project: %v", err)
		}
	})

	t.Run("list filters and sorts by name", func(t *testing.T) {
		project := newProject(t)
		for _, tpl := range []*models.Template{
			NewTemplate(t, project, "zeta", accounttype.SSH),
			NewTemplate(t, project, "alpha", accounttype.Postgres),
			NewTemplate(t, project, "mid", accounttype.MySQL),
		} {
			if _, err := s.Create(ctx, tpl); err != nil {
				t.Fatal(err)
			}
		}
		all, err := s.ListByProject(ctx, project, store.Filter{})
		if err != nil || len(all) != 3 || all[0].Template.Name() != "alpha" || all[2].Template.Name() != "zeta" {
			t.Fatalf("list: %v %v", all, err)
		}
		if all[0].AccountCount != 0 {
			t.Fatalf("account count: %d", all[0].AccountCount)
		}
		byType, err := s.ListByProject(ctx, project, store.Filter{Type: accounttype.MySQL})
		must(t, err)
		if len(byType) != 1 || byType[0].Template.Name() != "mid" {
			t.Fatalf("type filter: %v", byType)
		}
		bySearch, err := s.ListByProject(ctx, project, store.Filter{Search: "ZET"})
		must(t, err)
		if len(bySearch) != 1 || bySearch[0].Template.Name() != "zeta" {
			t.Fatalf("name search: %v", bySearch)
		}
		byTypeSearch, err := s.ListByProject(ctx, project, store.Filter{Search: "postgres"})
		must(t, err)
		if len(byTypeSearch) != 1 || byTypeSearch[0].Template.Name() != "alpha" {
			t.Fatalf("type search: %v", byTypeSearch)
		}
	})

	t.Run("save applies changes and delete removes", func(t *testing.T) {
		project := newProject(t)
		created, err := s.Create(ctx, NewTemplate(t, project, "before", accounttype.Postgres))
		if err != nil {
			t.Fatal(err)
		}
		name, desc := "after", "described"
		descPtr := &desc
		if err := created.Apply(&models.Change{Name: &name, Description: &descPtr, Settings: json.RawMessage(`{"rotation":{"enabled":true,"intervalSeconds":7200}}`)}); err != nil {
			t.Fatal(err)
		}
		saved, err := s.Save(ctx, created)
		if err != nil || saved == nil || saved.Name() != "after" || *saved.Record().Description != "described" {
			t.Fatalf("Save: %v %v", saved, err)
		}
		if r := saved.Settings().Rotation; r == nil || *r.IntervalSeconds != 7200 {
			t.Fatalf("settings not saved: %s", saved.RawSettings())
		}
		if err := s.RescheduleRotations(ctx, saved.ID(), true); err != nil {
			t.Fatal(err)
		}
		if err := s.RescheduleHeartbeats(ctx, saved.ID(), false); err != nil {
			t.Fatal(err)
		}
		st, err := s.Stats(ctx, saved.ID())
		if err != nil || st.AccountCount != 0 {
			t.Fatalf("Stats: %+v %v", st, err)
		}
		deleted, err := s.Delete(ctx, saved.ID())
		if err != nil || deleted == nil || deleted.ID() != saved.ID() {
			t.Fatalf("Delete: %v %v", deleted, err)
		}
		if got, err := s.FindByID(ctx, saved.ID()); err != nil || got != nil {
			t.Fatal("still found after delete")
		}
	})
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}
