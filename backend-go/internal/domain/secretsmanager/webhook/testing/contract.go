package webhooktest

import (
	"errors"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/webhook/models"
	"github.com/infisical/api/internal/domain/secretsmanager/webhook/store"
)

// NewEnvironment returns a project ID and one of its environments the store can attach webhooks to
// (real rows for Postgres, registered values for the fake).
type NewEnvironment func(t *testing.T, slug string) (projectID string, env models.Environment)

func newHook(projectID string, env models.Environment, path string) *models.Webhook {
	return models.New(models.NewInput{
		ProjectID: projectID, Environment: env, SecretPath: path, Type: models.TypeGeneral,
		EncryptedURL: []byte("url-cipher"), Events: []models.Event{models.EventSecretModified},
	})
}

// RunStoreContract is the behaviour every store.Store must have.
func RunStoreContract(t *testing.T, s store.Store, newEnv NewEnvironment) {
	t.Helper()
	ctx := t.Context()

	t.Run("create then find by id with its environment", func(t *testing.T) {
		project, env := newEnv(t, "dev")
		hook := newHook(project, env, "/app")
		created, err := s.Create(ctx, hook)
		if err != nil {
			t.Fatal(err)
		}
		rec := created.Record()
		if rec.ID != hook.ID() || rec.ProjectID != project || rec.Environment != env || rec.CreatedAt.IsZero() ||
			string(rec.EncryptedURL) != "url-cipher" || rec.EncryptedPassKey != nil || rec.IsDisabled {
			t.Fatalf("unexpected created webhook: %+v", rec)
		}
		found, err := s.FindByID(ctx, rec.ID)
		if err != nil || found == nil || found.Record().Environment != env || len(found.EventsFilter()) != 1 {
			t.Fatalf("FindByID: %+v %v", found, err)
		}
	})

	t.Run("missing rows are nil without error", func(t *testing.T) {
		project, _ := newEnv(t, "dev")
		if h, err := s.FindByID(ctx, uuid.New()); h != nil || err != nil {
			t.Fatalf("FindByID: %+v %v", h, err)
		}
		if h, err := s.Delete(ctx, uuid.New()); h != nil || err != nil {
			t.Fatalf("Delete: %+v %v", h, err)
		}
		if e, err := s.FindEnvironment(ctx, project, "nope"); e != nil || err != nil {
			t.Fatalf("FindEnvironment: %+v %v", e, err)
		}
	})

	t.Run("find environment by slug", func(t *testing.T) {
		project, env := newEnv(t, "staging")
		got, err := s.FindEnvironment(ctx, project, "staging")
		if err != nil || got == nil || *got != env {
			t.Fatalf("FindEnvironment: %+v %v", got, err)
		}
	})

	t.Run("list filters and orders oldest first, count covers the project", func(t *testing.T) {
		project, env := newEnv(t, "dev")
		first, _ := s.Create(ctx, newHook(project, env, "/a"))
		second, _ := s.Create(ctx, newHook(project, env, "/b"))
		all, err := s.List(ctx, project, "", "")
		if err != nil || len(all) != 2 || all[0].ID() != first.ID() || all[1].ID() != second.ID() {
			t.Fatalf("List: %v %v", all, err)
		}
		byPath, _ := s.List(ctx, project, "dev", "/b")
		if len(byPath) != 1 || byPath[0].ID() != second.ID() {
			t.Fatalf("List by path: %v", byPath)
		}
		if none, _ := s.List(ctx, project, "prod", ""); len(none) != 0 {
			t.Fatalf("List other env: %v", none)
		}
		if n, err := s.CountByProject(ctx, project); err != nil || n != 2 {
			t.Fatalf("CountByProject: %d %v", n, err)
		}
	})

	t.Run("save writes status, disabled and filter", func(t *testing.T) {
		project, env := newEnv(t, "dev")
		hook, _ := s.Create(ctx, newHook(project, env, "/"))
		hook.SetDisabled(true)
		hook.FilterEvents(nil)
		hook.RecordDelivery(errors.New("boom"))
		saved, err := s.Save(ctx, hook)
		if err != nil {
			t.Fatal(err)
		}
		rec := saved.Record()
		if !rec.IsDisabled || len(rec.FilteredEvents) != 0 || *rec.LastStatus != "failed" || *rec.LastRunErrorMessage != "boom" {
			t.Fatalf("unexpected saved: %+v", rec)
		}
		saved.RecordDelivery(nil)
		again, _ := s.Save(ctx, saved)
		if r := again.Record(); *r.LastStatus != "success" || r.LastRunErrorMessage != nil {
			t.Fatalf("unexpected saved: %+v", r)
		}
	})

	t.Run("delete returns the row and removes it", func(t *testing.T) {
		project, env := newEnv(t, "dev")
		hook, _ := s.Create(ctx, newHook(project, env, "/"))
		deleted, err := s.Delete(ctx, hook.ID())
		if err != nil || deleted == nil || deleted.ID() != hook.ID() {
			t.Fatalf("Delete: %+v %v", deleted, err)
		}
		if h, _ := s.FindByID(ctx, hook.ID()); h != nil {
			t.Fatal("still present")
		}
	})
}
