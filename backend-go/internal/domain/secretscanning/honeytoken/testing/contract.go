package honeytokentest

import (
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretscanning/honeytoken/models"
	"github.com/infisical/api/internal/domain/secretscanning/honeytoken/store"
)

// RunStoreContract checks the behavior the service relies on. newProject returns a new project and its organization.
func RunStoreContract(t *testing.T, s store.Store, seed Seeder, newProject func(t *testing.T) (string, uuid.UUID)) {
	t.Helper()
	ctx := t.Context()
	must := func(id uuid.UUID, err error) uuid.UUID {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
		return id
	}

	project, org := newProject(t)
	envID, root, err := seed.Environment(ctx, project, "dev")
	if err != nil {
		t.Fatal(err)
	}
	app := must(seed.Folder(ctx, root, "app"))
	nested := must(seed.Folder(ctx, app, "db"))
	live := must(seed.HoneyToken(ctx, HoneyTokenSeed{ProjectID: project, FolderID: &app, Name: "live"}))
	folderless := must(seed.HoneyToken(ctx, HoneyTokenSeed{ProjectID: project, Name: "folderless"}))
	must(seed.HoneyToken(ctx, HoneyTokenSeed{ProjectID: project, FolderID: &root, Name: "revoked", Status: models.StatusRevoked}))
	must(seed.HoneyToken(ctx, HoneyTokenSeed{ProjectID: project, FolderID: &nested, Name: "triggered", Status: models.StatusTriggered}))

	t.Run("finds a live token with its environment and folder name", func(t *testing.T) {
		ht, err := s.FindLive(ctx, live)
		if err != nil || ht == nil {
			t.Fatalf("FindLive = %v, %v", ht, err)
		}
		if ht.Name != "live" || ht.FolderID != app || ht.ProjectID != project || ht.Status != models.StatusActive || ht.Type != models.TypeAWS ||
			ht.Config.ManagedBy != models.ManagedByInstance || ht.SecretsMapping["accessKeyId"] != "AWS_ACCESS_KEY_ID" {
			t.Fatalf("token = %+v", ht)
		}
		if ht.Environment == nil || ht.Environment.ID != envID || ht.Environment.Slug != "dev" || ht.FolderName == nil || *ht.FolderName != "app" {
			t.Fatalf("location = %+v, %v", ht.Environment, ht.FolderName)
		}
		for _, id := range []uuid.UUID{folderless, uuid.New()} {
			if ht, err := s.FindLive(ctx, id); ht != nil || err != nil {
				t.Fatalf("FindLive(%s) = %v, %v", id, ht, err)
			}
		}
	})

	t.Run("builds a folder's secret path within its project", func(t *testing.T) {
		for folder, want := range map[uuid.UUID]string{root: "/", app: "/app", nested: "/app/db"} {
			loc, err := s.FolderLocation(ctx, project, folder)
			if err != nil || loc == nil || loc.EnvironmentSlug != "dev" || loc.SecretPath != want {
				t.Fatalf("FolderLocation(%s) = %+v, %v, want %s", folder, loc, err, want)
			}
		}
		other, _ := newProject(t)
		if loc, err := s.FolderLocation(ctx, other, app); loc != nil || err != nil {
			t.Fatalf("other project = %+v, %v", loc, err)
		}
	})

	t.Run("counts the organization's unrevoked live tokens", func(t *testing.T) {
		if n, err := s.CountLiveByOrg(ctx, org); n != 2 || err != nil {
			t.Fatalf("count = %d, %v", n, err)
		}
		_, otherOrg := newProject(t)
		if n, _ := s.CountLiveByOrg(ctx, otherOrg); n != 0 {
			t.Fatalf("other org count = %d", n)
		}
	})

	t.Run("lists events newest first, after the last reset", func(t *testing.T) {
		base := time.Now().Add(-time.Hour).Truncate(time.Millisecond)
		old := must(seed.Event(ctx, live, base))
		mid := must(seed.Event(ctx, live, base.Add(time.Minute)))
		recent := must(seed.Event(ctx, live, base.Add(2*time.Minute)))
		ids := func(events []models.Event) []uuid.UUID {
			out := make([]uuid.UUID, len(events))
			for i, e := range events {
				out[i] = e.ID
			}
			return out
		}
		all, err := s.ListEvents(ctx, live, nil, 0, 10)
		if err != nil || !slices.Equal(ids(all), []uuid.UUID{recent, mid, old}) || all[0].HoneyTokenID != live || all[0].EventType == "" {
			t.Fatalf("all = %v, %v", ids(all), err)
		}
		page, _ := s.ListEvents(ctx, live, nil, 1, 1)
		if !slices.Equal(ids(page), []uuid.UUID{mid}) {
			t.Fatalf("page = %v", ids(page))
		}
		since := base.Add(time.Minute)
		after, _ := s.ListEvents(ctx, live, &since, 0, 10)
		if !slices.Equal(ids(after), []uuid.UUID{recent}) {
			t.Fatalf("after reset = %v", ids(after))
		}
		if n, err := s.CountEvents(ctx, live, nil); n != 3 || err != nil {
			t.Fatalf("count = %d, %v", n, err)
		}
		if n, _ := s.CountEvents(ctx, live, &since); n != 1 {
			t.Fatalf("count after reset = %d", n)
		}
	})

	t.Run("a token whose environment is pending deletion has no location", func(t *testing.T) {
		if err := seed.SoftDeleteEnvironment(ctx, envID); err != nil {
			t.Fatal(err)
		}
		ht, err := s.FindLive(ctx, live)
		if err != nil || ht == nil || ht.Environment != nil || ht.FolderName != nil {
			t.Fatalf("FindLive = %+v, %v", ht, err)
		}
		if loc, _ := s.FolderLocation(ctx, project, app); loc != nil {
			t.Fatalf("location = %+v", loc)
		}
	})
}
