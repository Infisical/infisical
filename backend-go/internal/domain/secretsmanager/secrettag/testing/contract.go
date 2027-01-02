package secrettagtest

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secrettag/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secrettag/store"
)

// RunStoreContract is the behaviour every store.Store must have. newProject
// returns the ID of a project the store can attach tags to (a real row for
// Postgres, any unique string for the fake).
func RunStoreContract(t *testing.T, s store.Store, newProject func(t *testing.T) string) {
	t.Helper()
	ctx := t.Context()
	color := "#fff"

	t.Run("create then find by id and slug", func(t *testing.T) {
		project := newProject(t)
		created, err := s.Create(ctx, &models.Tag{ProjectID: project, Slug: "prod", Color: &color, CreatedByActorType: "user"})
		if err != nil {
			t.Fatal(err)
		}
		if created.ID == uuid.Nil || created.CreatedAt.IsZero() || created.Slug != "prod" || *created.Color != color {
			t.Fatalf("unexpected created tag: %+v", created)
		}
		byID, err := s.FindByID(ctx, created.ID)
		if err != nil || byID == nil || byID.ID != created.ID {
			t.Fatalf("FindByID: %+v %v", byID, err)
		}
		bySlug, err := s.FindBySlug(ctx, project, "prod")
		if err != nil || bySlug == nil || bySlug.ID != created.ID {
			t.Fatalf("FindBySlug: %+v %v", bySlug, err)
		}
	})

	t.Run("missing rows are nil without error", func(t *testing.T) {
		project := newProject(t)
		if got, err := s.FindByID(ctx, uuid.New()); got != nil || err != nil {
			t.Fatalf("FindByID: %+v %v", got, err)
		}
		if got, err := s.FindBySlug(ctx, project, "nope"); got != nil || err != nil {
			t.Fatalf("FindBySlug: %+v %v", got, err)
		}
		if got, err := s.Update(ctx, uuid.New(), models.Patch{}); got != nil || err != nil {
			t.Fatalf("Update: %+v %v", got, err)
		}
		if got, err := s.Delete(ctx, uuid.New()); got != nil || err != nil {
			t.Fatalf("Delete: %+v %v", got, err)
		}
	})

	t.Run("list and count are scoped to the project, oldest first", func(t *testing.T) {
		project, other := newProject(t), newProject(t)
		for _, slug := range []string{"a", "b", "c"} {
			if _, err := s.Create(ctx, &models.Tag{ProjectID: project, Slug: slug, CreatedByActorType: "user"}); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := s.Create(ctx, &models.Tag{ProjectID: other, Slug: "a", CreatedByActorType: "user"}); err != nil {
			t.Fatal(err)
		}
		tags, err := s.ListByProject(ctx, project)
		if err != nil || len(tags) != 3 || tags[0].Slug != "a" || tags[2].Slug != "c" {
			t.Fatalf("ListByProject: %+v %v", tags, err)
		}
		if n, err := s.CountByProject(ctx, project); err != nil || n != 3 {
			t.Fatalf("CountByProject: %d %v", n, err)
		}
		if empty, err := s.ListByProject(ctx, newProject(t)); err != nil || empty == nil || len(empty) != 0 {
			t.Fatalf("empty list must be a non-nil empty slice: %v %v", empty, err)
		}
	})

	t.Run("update changes only the patched fields", func(t *testing.T) {
		project := newProject(t)
		created, _ := s.Create(ctx, &models.Tag{ProjectID: project, Slug: "old", Color: &color, CreatedByActorType: "user"})
		slug := "new"
		updated, err := s.Update(ctx, created.ID, models.Patch{Slug: &slug})
		if err != nil || updated.Slug != "new" || *updated.Color != color {
			t.Fatalf("Update: %+v %v", updated, err)
		}
	})

	t.Run("delete returns the row and removes it", func(t *testing.T) {
		project := newProject(t)
		created, _ := s.Create(ctx, &models.Tag{ProjectID: project, Slug: "gone", CreatedByActorType: "user"})
		deleted, err := s.Delete(ctx, created.ID)
		if err != nil || deleted == nil || deleted.ID != created.ID {
			t.Fatalf("Delete: %+v %v", deleted, err)
		}
		if got, _ := s.FindByID(ctx, created.ID); got != nil {
			t.Fatal("tag still present after delete")
		}
	})
}
