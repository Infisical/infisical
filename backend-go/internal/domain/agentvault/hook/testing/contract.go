package hooktest

import (
	"context"
	"errors"
	"testing"

	"github.com/google/uuid"

	avmodels "github.com/infisical/api/internal/domain/agentvault/agentvault/models"
	"github.com/infisical/api/internal/domain/agentvault/hook/models"
	"github.com/infisical/api/internal/domain/agentvault/hook/store"
)

// TB is the part of testing.TB fixtures use.
type TB interface {
	Helper()
	Fatalf(format string, args ...any)
}

// ServiceSeed is a service using (or not using) a hook, optionally linked to a bundle.
type ServiceSeed struct {
	ProjectID string
	Name      string
	HookID    *uuid.UUID
	BundleID  string
	Inline    bool
}

// Fixtures seed the rows a hook store reads but does not own.
type Fixtures interface {
	Project(t TB) string
	Bundle(t TB, projectID string) string
	Service(t TB, seed ServiceSeed) uuid.UUID
}

func fields(name, url string) models.Fields {
	return models.Fields{Name: name, URL: url}
}

// RunStoreContract checks behavior every Store must share.
func RunStoreContract(t *testing.T, s store.Store, fx Fixtures) {
	ctx := context.Background()

	create := func(t *testing.T, projectID, name, url string) *models.Hook {
		t.Helper()
		h, err := s.Create(ctx, models.NewHook(projectID, fields(name, url), []byte("sealed")))
		if err != nil || h == nil {
			t.Fatalf("Create(%s): %v", name, err)
		}
		return h
	}

	t.Run("create, find by id and by name ignoring case", func(t *testing.T) {
		project := fx.Project(t)
		description := "checks"
		created, err := s.Create(ctx, models.NewHook(project, models.Fields{Name: "audit-hook", Description: &description, URL: "https://h.example.com"}, []byte("sealed")))
		if err != nil {
			t.Fatal(err)
		}
		if created.ID() == uuid.Nil || created.CreatedAt().IsZero() || *created.Description() != "checks" || string(created.EncryptedSecret()) != "sealed" {
			t.Fatalf("created = %+v", created)
		}
		got, err := s.FindByID(ctx, project, created.ID())
		if err != nil || got == nil || got.Name() != "audit-hook" {
			t.Fatalf("FindByID = %v, %v", got, err)
		}
		if other, _ := s.FindByID(ctx, fx.Project(t), created.ID()); other != nil {
			t.Fatal("FindByID crossed projects")
		}
		if missing, err := s.FindByID(ctx, project, uuid.New()); missing != nil || err != nil {
			t.Fatalf("missing = %v, %v", missing, err)
		}
		if byName, _ := s.FindByName(ctx, project, "AUDIT-HOOK", nil); byName == nil || byName.ID() != created.ID() {
			t.Fatal("FindByName is not case-insensitive")
		}
		id := created.ID()
		if excluded, _ := s.FindByName(ctx, project, "audit-hook", &id); excluded != nil {
			t.Fatal("FindByName did not exclude")
		}
	})

	t.Run("a name is unique per project ignoring case", func(t *testing.T) {
		project := fx.Project(t)
		create(t, project, "dup", "https://a.example.com")
		if _, err := s.Create(ctx, models.NewHook(project, fields("DUP", "https://b.example.com"), []byte("x"))); !errors.Is(err, store.ErrNameTaken) {
			t.Fatalf("err = %v, want ErrNameTaken", err)
		}
		create(t, fx.Project(t), "dup", "https://a.example.com")
	})

	t.Run("list filters, orders and pages", func(t *testing.T) {
		project := fx.Project(t)
		create(t, project, "charlie", "https://one.example.com")
		create(t, project, "alpha", "https://two.example.com/100%25")
		create(t, project, "bravo", "https://three.example.com")
		hooks, total, err := s.List(ctx, store.ListFilter{ProjectID: project, Limit: 2, Offset: 0})
		if err != nil || total != 3 || len(hooks) != 2 || hooks[0].Name() != "alpha" || hooks[1].Name() != "bravo" {
			t.Fatalf("page = %v total=%d err=%v", hooks, total, err)
		}
		hooks, _, _ = s.List(ctx, store.ListFilter{ProjectID: project, Limit: 2, Offset: 2})
		if len(hooks) != 1 || hooks[0].Name() != "charlie" {
			t.Fatalf("page 2 = %v", hooks)
		}
		hooks, total, _ = s.List(ctx, store.ListFilter{ProjectID: project, Search: "THREE", Limit: 20})
		if total != 1 || hooks[0].Name() != "bravo" {
			t.Fatalf("url search = %v", hooks)
		}
		hooks, total, _ = s.List(ctx, store.ListFilter{ProjectID: project, Search: "%", Limit: 20})
		if total != 1 || hooks[0].Name() != "alpha" {
			t.Fatalf("a %% is matched literally, got %v", hooks)
		}
	})

	t.Run("update keeps id and project", func(t *testing.T) {
		project := fx.Project(t)
		h := create(t, project, "before", "https://a.example.com")
		after := "after"
		url := "https://b.example.com"
		updated, err := s.Update(ctx, h.Apply(models.Change{Name: &after, URL: &url, EncryptedSecret: []byte("new"), ClearDescription: true}))
		if err != nil || updated.ID() != h.ID() || updated.Name() != "after" || updated.URL() != url || string(updated.EncryptedSecret()) != "new" {
			t.Fatalf("updated = %+v, %v", updated, err)
		}
		locked, err := s.LockByID(ctx, project, h.ID())
		if err != nil || locked == nil || locked.Name() != "after" {
			t.Fatalf("LockByID = %v, %v", locked, err)
		}
		create(t, project, "taken", "https://c.example.com")
		taken := "TAKEN"
		if _, err := s.Update(ctx, updated.Apply(models.Change{Name: &taken})); !errors.Is(err, store.ErrNameTaken) {
			t.Fatalf("rename onto a taken name: %v", err)
		}
	})

	t.Run("used by follows reach, skips other hooks and orders by name", func(t *testing.T) {
		project := fx.Project(t)
		h := create(t, project, "used", "https://a.example.com")
		other := create(t, project, "other", "https://b.example.com")
		bundle := fx.Bundle(t, project)
		id := h.ID()
		otherID := other.ID()
		inBundle := fx.Service(t, ServiceSeed{ProjectID: project, Name: "zeta", HookID: &id, BundleID: bundle})
		granted := fx.Service(t, ServiceSeed{ProjectID: project, Name: "alpha", HookID: &id})
		fx.Service(t, ServiceSeed{ProjectID: project, Name: "beta", HookID: &otherID})
		fx.Service(t, ServiceSeed{ProjectID: project, Name: "gamma"})

		all, err := s.FindUsedBy(ctx, []uuid.UUID{id}, avmodels.EverythingReach())
		if err != nil || len(all[id]) != 2 || all[id][0].ID != granted || all[id][1].ID != inBundle {
			t.Fatalf("admin reach = %+v, %v", all, err)
		}
		viaBundle, _ := s.FindUsedBy(ctx, []uuid.UUID{id}, avmodels.Reach{AccessBundles: avmodels.IDs{IDs: []string{bundle}}})
		if len(viaBundle[id]) != 1 || viaBundle[id][0].ID != inBundle {
			t.Fatalf("bundle reach = %+v", viaBundle)
		}
		viaGrant, _ := s.FindUsedBy(ctx, []uuid.UUID{id}, avmodels.Reach{GrantedServices: avmodels.IDs{IDs: []string{granted.String()}}})
		if len(viaGrant[id]) != 1 || viaGrant[id][0].ID != granted || viaGrant[id][0].HostPattern == nil {
			t.Fatalf("grant reach = %+v", viaGrant)
		}
		nothing, _ := s.FindUsedBy(ctx, []uuid.UUID{id}, avmodels.Reach{})
		if len(nothing) != 0 {
			t.Fatalf("empty reach = %+v", nothing)
		}
	})

	t.Run("delete detaches its services", func(t *testing.T) {
		project := fx.Project(t)
		h := create(t, project, "gone", "https://a.example.com")
		id := h.ID()
		first := fx.Service(t, ServiceSeed{ProjectID: project, Name: "one", HookID: &id})
		second := fx.Service(t, ServiceSeed{ProjectID: project, Name: "two", HookID: &id})
		refs, err := s.LockServicesUsing(ctx, project, id)
		if err != nil || len(refs) != 2 || refs[0].ID.String() > refs[1].ID.String() {
			t.Fatalf("LockServicesUsing = %+v, %v", refs, err)
		}
		if err := s.DetachFromServices(ctx, []uuid.UUID{first, second}); err != nil {
			t.Fatal(err)
		}
		if err := s.Delete(ctx, id); err != nil {
			t.Fatal(err)
		}
		if got, _ := s.FindByID(ctx, project, id); got != nil {
			t.Fatal("hook still there")
		}
		if refs, _ := s.LockServicesUsing(ctx, project, id); len(refs) != 0 {
			t.Fatalf("services still attached: %+v", refs)
		}
	})
}
