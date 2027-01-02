package secrettagtest

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secrettag/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secrettag/store"
)

func newTag(t *testing.T, project, slug string) *models.Tag {
	t.Helper()
	tag, err := models.New(models.NewInput{
		ProjectID: project, Slug: slug, Color: "#fff", CreatedBy: uuid.New(), CreatedByActorType: "user",
	})
	if err != nil {
		t.Fatal(err)
	}
	return tag
}

// RunStoreContract is the behaviour every store.Store must have. newProject
// returns the ID of a project the store can attach tags to (a real row for
// Postgres, any unique string for the fake).
func RunStoreContract(t *testing.T, s store.Store, newProject func(t *testing.T) string) {
	t.Helper()
	ctx := t.Context()

	t.Run("create then find by id and slug", func(t *testing.T) {
		project := newProject(t)
		tag := newTag(t, project, "prod")
		created, err := s.Create(ctx, tag)
		if err != nil {
			t.Fatal(err)
		}
		rec := created.Record()
		if rec.ID != tag.ID() || rec.CreatedAt.IsZero() || rec.Slug != "prod" || *rec.Color != "#fff" {
			t.Fatalf("unexpected created tag: %+v", rec)
		}
		byID, err := s.FindByID(ctx, rec.ID)
		if err != nil || byID == nil || byID.ID() != rec.ID {
			t.Fatalf("FindByID: %+v %v", byID, err)
		}
		bySlug, err := s.FindBySlug(ctx, project, "prod")
		if err != nil || bySlug == nil || bySlug.ID() != rec.ID {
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
		if got, err := s.Save(ctx, newTag(t, project, "never-stored")); got != nil || err != nil {
			t.Fatalf("Save: %+v %v", got, err)
		}
		if got, err := s.Delete(ctx, uuid.New()); got != nil || err != nil {
			t.Fatalf("Delete: %+v %v", got, err)
		}
	})

	t.Run("list and count are scoped to the project, oldest first", func(t *testing.T) {
		project, other := newProject(t), newProject(t)
		for _, slug := range []string{"a", "b", "c"} {
			if _, err := s.Create(ctx, newTag(t, project, slug)); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := s.Create(ctx, newTag(t, other, "a")); err != nil {
			t.Fatal(err)
		}
		tags, err := s.ListByProject(ctx, project)
		if err != nil || len(tags) != 3 || tags[0].Slug() != "a" || tags[2].Slug() != "c" {
			t.Fatalf("ListByProject: %+v %v", tags, err)
		}
		if n, err := s.CountByProject(ctx, project); err != nil || n != 3 {
			t.Fatalf("CountByProject: %d %v", n, err)
		}
		if empty, err := s.ListByProject(ctx, newProject(t)); err != nil || empty == nil || len(empty) != 0 {
			t.Fatalf("empty list must be a non-nil empty slice: %v %v", empty, err)
		}
	})

	t.Run("save writes a rename and keeps the rest", func(t *testing.T) {
		project := newProject(t)
		created, err := s.Create(ctx, newTag(t, project, "old"))
		if err != nil {
			t.Fatal(err)
		}
		if err := created.Rename("new"); err != nil {
			t.Fatal(err)
		}
		saved, err := s.Save(ctx, created)
		if err != nil || saved.Slug() != "new" || *saved.Record().Color != "#fff" {
			t.Fatalf("Save: %+v %v", saved, err)
		}
		if found, _ := s.FindBySlug(ctx, project, "old"); found != nil {
			t.Fatal("old slug still resolves after rename")
		}
	})

	t.Run("delete returns the row and removes it", func(t *testing.T) {
		project := newProject(t)
		created, err := s.Create(ctx, newTag(t, project, "gone"))
		if err != nil {
			t.Fatal(err)
		}
		deleted, err := s.Delete(ctx, created.ID())
		if err != nil || deleted == nil || deleted.ID() != created.ID() {
			t.Fatalf("Delete: %+v %v", deleted, err)
		}
		if got, _ := s.FindByID(ctx, created.ID()); got != nil {
			t.Fatal("tag still present after delete")
		}
	})
}
