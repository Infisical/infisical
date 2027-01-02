package insightstest

import (
	"context"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/insights/store"
)

// RunStoreContract checks s against the reads the insights service relies on. seed adds the rows
// each case needs to the same database s reads.
func RunStoreContract(t *testing.T, s store.Store, seed Seeder) {
	ctx := context.Background()
	old := time.Now().AddDate(0, 0, -200).UTC().Truncate(time.Millisecond)

	t.Run("FindProject returns nil for an unknown project", func(t *testing.T) {
		sc := seed.NewProject(t, "", true)
		got, err := s.FindProject(ctx, sc.ProjectID)
		if err != nil || got == nil || got.OrgID != sc.OrgID || !got.UsesSecretV2Bridge() || !got.SecretBlindIndexEnabled {
			t.Fatalf("FindProject = %+v, %v", got, err)
		}
		if got, err := s.FindProject(ctx, uuid.NewString()); err != nil || got != nil {
			t.Fatalf("FindProject(unknown) = %+v, %v", got, err)
		}
	})

	t.Run("FindOrgSecretValueTracking tells an unknown org from a disabled one", func(t *testing.T) {
		sc := seed.NewProject(t, "", true)
		if found, enabled, err := s.FindOrgSecretValueTracking(ctx, sc.OrgID); err != nil || !found || enabled {
			t.Fatalf("disabled org = %v, %v, %v", found, enabled, err)
		}
		seed.SetOrgTracking(t, sc.OrgID, true)
		if found, enabled, err := s.FindOrgSecretValueTracking(ctx, sc.OrgID); err != nil || !found || !enabled {
			t.Fatalf("enabled org = %v, %v, %v", found, enabled, err)
		}
		if found, _, err := s.FindOrgSecretValueTracking(ctx, uuid.NewString()); err != nil || found {
			t.Fatalf("unknown org = %v, %v", found, err)
		}
	})

	t.Run("FolderPaths leaves out the root and folders of other projects", func(t *testing.T) {
		sc := seed.NewProject(t, "", true)
		other := seed.NewProject(t, "", true)
		a := seed.AddFolder(t, sc, sc.RootFolderID, "a")
		b := seed.AddFolder(t, sc, a, "b")
		foreign := seed.AddFolder(t, other, other.RootFolderID, "x")
		got, err := s.FolderPaths(ctx, sc.ProjectID, []string{sc.RootFolderID, a, b, foreign})
		if err != nil {
			t.Fatal(err)
		}
		want := map[string]string{sc.RootFolderID: "/", a: "/a", b: "/a/b"}
		if len(got) != len(want) || got[sc.RootFolderID] != "/" || got[a] != "/a" || got[b] != "/a/b" {
			t.Fatalf("FolderPaths = %v, want %v", got, want)
		}
	})

	t.Run("stale secrets are shared secrets unchanged since the cutoff, oldest first", func(t *testing.T) {
		sc := seed.NewProject(t, "", true)
		seed.AddSecret(t, sc, Secret{FolderID: sc.RootFolderID, Key: "NEWER", UpdatedAt: old.AddDate(0, 0, 10)})
		seed.AddSecret(t, sc, Secret{FolderID: sc.RootFolderID, Key: "OLDEST", UpdatedAt: old})
		seed.AddSecret(t, sc, Secret{FolderID: sc.RootFolderID, Key: "PERSONAL", UpdatedAt: old, Personal: true})
		seed.AddSecret(t, sc, Secret{FolderID: sc.RootFolderID, Key: "FRESH"})
		cutoff := time.Now().AddDate(0, 0, -90)
		got, err := s.FindStaleSecrets(ctx, sc.ProjectID, cutoff, 0, 50)
		if err != nil || len(got) != 2 || got[0].Key != "OLDEST" || got[1].Key != "NEWER" || got[0].EnvironmentSlug != "dev" {
			t.Fatalf("FindStaleSecrets = %+v, %v", got, err)
		}
		if page, err := s.FindStaleSecrets(ctx, sc.ProjectID, cutoff, 1, 1); err != nil || len(page) != 1 || page[0].Key != "NEWER" {
			t.Fatalf("FindStaleSecrets(offset 1) = %+v, %v", page, err)
		}
		if n, err := s.CountStaleSecrets(ctx, sc.ProjectID, cutoff); err != nil || n != 2 {
			t.Fatalf("CountStaleSecrets = %d, %v", n, err)
		}
		if n, err := s.CountSecrets(ctx, sc.ProjectID); err != nil || n != 3 {
			t.Fatalf("CountSecrets = %d, %v", n, err)
		}
	})

	t.Run("CountFolders leaves out the environment root", func(t *testing.T) {
		sc := seed.NewProject(t, "", true)
		if n, err := s.CountFolders(ctx, sc.ProjectID); err != nil || n != 0 {
			t.Fatalf("CountFolders(empty) = %d, %v", n, err)
		}
		seed.AddFolder(t, sc, sc.RootFolderID, "a")
		if n, err := s.CountFolders(ctx, sc.ProjectID); err != nil || n != 1 {
			t.Fatalf("CountFolders = %d, %v", n, err)
		}
	})

	t.Run("FindDuplicateGroups groups shared secrets by project digest", func(t *testing.T) {
		sc := seed.NewProject(t, "", true)
		for _, s := range []Secret{
			{Key: "A", BlindIndex: "aaa", EncryptedValue: []byte("x")}, {Key: "B", BlindIndex: "aaa"},
			{Key: "C", BlindIndex: "bbb"}, {Key: "D", BlindIndex: "bbb", Personal: true},
		} {
			s.FolderID = sc.RootFolderID
			seed.AddSecret(t, sc, s)
		}
		got, err := s.FindDuplicateGroups(ctx, sc.ProjectID)
		if err != nil || len(got) != 1 || len(got[0].Secrets) != 2 {
			t.Fatalf("FindDuplicateGroups = %+v, %v", got, err)
		}
		keys := []string{got[0].Secrets[0].Key, got[0].Secrets[1].Key}
		slices.Sort(keys)
		if !slices.Equal(keys, []string{"A", "B"}) || got[0].Secrets[0].EnvironmentName != "Development" {
			t.Fatalf("group = %+v", got[0])
		}
	})

	t.Run("org digests match across the org's projects only", func(t *testing.T) {
		sc := seed.NewProject(t, "", true)
		sibling := seed.NewProject(t, sc.OrgID, true)
		stranger := seed.NewProject(t, "", true)
		seed.AddSecret(t, sc, Secret{FolderID: sc.RootFolderID, Key: "A", OrgBlindIndex: "ooo"})
		seed.AddSecret(t, sibling, Secret{FolderID: sibling.RootFolderID, Key: "B", OrgBlindIndex: "ooo"})
		seed.AddSecret(t, stranger, Secret{FolderID: stranger.RootFolderID, Key: "C", OrgBlindIndex: "ooo"})
		groups, err := s.FindOrgDuplicateGroups(ctx, sc.OrgID)
		if err != nil || len(groups) != 1 || len(groups[0].Secrets) != 2 {
			t.Fatalf("FindOrgDuplicateGroups = %+v, %v", groups, err)
		}
		matches, err := s.FindSecretsByOrgDigest(ctx, sc.OrgID, "ooo", 10)
		if err != nil || len(matches) != 2 {
			t.Fatalf("FindSecretsByOrgDigest = %+v, %v", matches, err)
		}
		for _, m := range matches {
			if m.ProjectID == sc.ProjectID && m.ProjectName != sc.ProjectName {
				t.Fatalf("match = %+v, want project name %q", m, sc.ProjectName)
			}
		}
		if limited, err := s.FindSecretsByOrgDigest(ctx, sc.OrgID, "ooo", 1); err != nil || len(limited) != 1 {
			t.Fatalf("FindSecretsByOrgDigest(limit 1) = %+v, %v", limited, err)
		}
	})

	t.Run("FindUsers returns the named users", func(t *testing.T) {
		id := seed.AddUser(t, "Ada", "Lovelace")
		got, err := s.FindUsers(ctx, []string{id, uuid.NewString()})
		if err != nil || len(got) != 1 || got[0].ID != id || got[0].FirstName == nil || *got[0].FirstName != "Ada" {
			t.Fatalf("FindUsers = %+v, %v", got, err)
		}
	})

	t.Run("project event counts keep to the window and the event types", func(t *testing.T) {
		sc := seed.NewProject(t, "", true)
		day := time.Now().UTC().Truncate(24 * time.Hour).Add(-24 * time.Hour)
		meta := map[string]any{"userId": "u1", "email": "a@example.com"}
		seed.AddEvent(t, sc, Event{Type: "get-secret", Actor: "user", Metadata: meta, CreatedAt: day.Add(time.Hour)})
		seed.AddEvent(t, sc, Event{Type: "get-secret", Actor: "user", Metadata: meta, CreatedAt: day.Add(2 * time.Hour)})
		seed.AddEvent(t, sc, Event{Type: "get-secrets", Actor: "identity", Metadata: map[string]any{"identityId": "i1"}, CreatedAt: day.Add(25 * time.Hour)})
		seed.AddEvent(t, sc, Event{Type: "create-secret", Actor: "user", Metadata: meta, CreatedAt: day.Add(time.Hour)})
		seed.AddEvent(t, sc, Event{Type: "get-secret", Actor: "user", Metadata: meta, CreatedAt: day.AddDate(0, 0, -30)})
		q := store.EventQuery{OrgID: sc.OrgID, ProjectID: sc.ProjectID, EventTypes: []string{"get-secret", "get-secrets"},
			Start: day.AddDate(0, 0, -6), End: day.Add(48 * time.Hour)}
		byDate, err := s.CountProjectEventsByDateAndActor(ctx, q)
		if err != nil || len(byDate) != 2 {
			t.Fatalf("CountProjectEventsByDateAndActor = %+v, %v", byDate, err)
		}
		for _, row := range byDate {
			if row.Actor == "user" && (row.Count != 2 || row.Date != day.Format(time.DateOnly) || row.ActorMetadata["email"] != "a@example.com") {
				t.Fatalf("user row = %+v", row)
			}
		}
		byActor, err := s.CountProjectEventsByActor(ctx, q)
		if err != nil || len(byActor) != 2 {
			t.Fatalf("CountProjectEventsByActor = %+v, %v", byActor, err)
		}
	})

	t.Run("a project with nothing in it counts zero", func(t *testing.T) {
		sc := seed.NewProject(t, "", true)
		for name, count := range map[string]func(context.Context, string) (int, error){
			"CountDynamicSecrets": s.CountDynamicSecrets, "CountRotations": s.CountRotations, "CountHoneyTokens": s.CountHoneyTokens,
		} {
			if n, err := count(ctx, sc.ProjectID); err != nil || n != 0 {
				t.Fatalf("%s = %d, %v", name, n, err)
			}
		}
		for name, count := range map[string]func(context.Context, string) (int, error){
			"CountActiveLeases": s.CountActiveLeases, "CountProjectUsers": s.CountProjectUsers, "CountProjectIdentities": s.CountProjectIdentities,
		} {
			if n, err := count(ctx, sc.OrgID); err != nil || n != 0 {
				t.Fatalf("%s = %d, %v", name, n, err)
			}
		}
		if r, err := s.FindRotations(ctx, sc.ProjectID); err != nil || len(r) != 0 {
			t.Fatalf("FindRotations = %+v, %v", r, err)
		}
		if r, err := s.FindRemindersDue(ctx, sc.ProjectID, old, time.Now().AddDate(1, 0, 0)); err != nil || len(r) != 0 {
			t.Fatalf("FindRemindersDue = %+v, %v", r, err)
		}
	})
}
