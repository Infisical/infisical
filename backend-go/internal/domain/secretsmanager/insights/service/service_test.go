package service_test

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/insights/models"
	"github.com/infisical/api/internal/domain/secretsmanager/insights/service"
	insightstest "github.com/infisical/api/internal/domain/secretsmanager/insights/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/cache"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
)

type grants map[string]bool

func (g grants) Assert(action, subject string) error {
	if !g[action+":"+subject] {
		return errutil.Forbidden("You are not allowed to %s on %s", action, subject)
	}
	return nil
}
func (g grants) Can(action, subject string) bool { return g[action+":"+subject] }

type orgGrants map[string]bool

func (g orgGrants) Assert(action string) error {
	if !g[action] {
		return errutil.Forbidden("You are not allowed to %s on secrets-management-insights", action)
	}
	return nil
}

type fakePermissions struct {
	project     grants
	org         orgGrants
	projectAsks int
	orgAsks     int
}

func (p *fakePermissions) Project(context.Context, *auth.Identity, string) (service.ProjectAccess, error) {
	p.projectAsks++
	return p.project, nil
}

func (p *fakePermissions) Org(context.Context, *auth.Identity) (service.OrgAccess, error) {
	p.orgAsks++
	return p.org, nil
}

type fakePlans struct{ insights, honeyTokens bool }

func (p fakePlans) HasInsights(context.Context, uuid.UUID) bool    { return p.insights }
func (p fakePlans) HasHoneyTokens(context.Context, uuid.UUID) bool { return p.honeyTokens }

// fakeCipher "encrypts" by prefixing, and digests with a readable tag.
type fakeCipher struct{}

func (fakeCipher) Decrypt(b []byte) ([]byte, error)          { return b[len("enc:"):], nil }
func (fakeCipher) SecretBlindIndex(v []byte) (string, error) { return "digest:" + string(v), nil }

type fakeKeys struct{}

func (fakeKeys) ProjectCipher(context.Context, string) (service.Cipher, error) {
	return fakeCipher{}, nil
}
func (fakeKeys) OrgCipher(context.Context, uuid.UUID) (service.Cipher, error) {
	return fakeCipher{}, nil
}

// countingStore records the project warnings windows the service asks for.
type countingStore struct {
	*insightstest.FakeStore
	warningCalls []string
}

func (c *countingStore) FindProjectWarnings(ctx context.Context, orgID string, staleBefore time.Time, offset, limit int, onlyWithIssues bool) (models.ProjectWarnings, error) {
	c.warningCalls = append(c.warningCalls, fmt.Sprintf("%d+%d", offset, limit))
	return c.FakeStore.FindProjectWarnings(ctx, orgID, staleBefore, offset, limit, onlyWithIssues)
}

type fixture struct {
	svc   *service.Service
	store *countingStore
	perms *fakePermissions
	plans *fakePlans
	keys  *keystore.MemoryKeyStore
	sc    insightstest.Scope
	actor *auth.Identity
	now   time.Time
	deps  *service.Deps
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	fake := insightstest.NewFakeStore()
	sc := fake.NewProject(t, "", true)
	f := &fixture{
		store: &countingStore{FakeStore: fake},
		perms: &fakePermissions{
			project: grants{"read:insights": true, "read:honey-tokens": true},
			org:     orgGrants{"read": true, "search-all-secret-values": true},
		},
		plans: &fakePlans{insights: true, honeyTokens: true},
		keys:  keystore.NewMemoryKeyStore(),
		sc:    sc,
		actor: &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.MustParse(sc.OrgID)},
		now:   time.Date(2026, 3, 11, 12, 0, 0, 0, time.UTC),
	}
	logger := slog.New(slog.DiscardHandler)
	f.deps = &service.Deps{
		Store: f.store, Permissions: f.perms, Plans: f.plans, Keys: fakeKeys{},
		Cache: cache.New(f.keys, logger, nil), CacheTTL: f.keys, Now: func() time.Time { return f.now },
	}
	f.svc = service.New(t.Context(), logger, f.deps)
	return f
}

func wantError(t *testing.T, err error, status int, message string) {
	t.Helper()
	var e *errutil.Error
	if !errors.As(err, &e) || e.Status != status || (message != "" && e.Message != message) {
		t.Fatalf("err = %v, want %d %q", err, status, message)
	}
}

const planMessage = "Failed to access insights due to plan restriction. Upgrade your plan to access insights."

func TestProjectInsights_PlanIsCheckedBeforePermission(t *testing.T) {
	f := newFixture(t)
	f.plans.insights = false
	_, err := f.svc.Counts(t.Context(), f.actor, f.sc.ProjectID)
	wantError(t, err, 400, planMessage)
	if f.perms.projectAsks != 0 {
		t.Fatalf("project permission read %d times, want 0", f.perms.projectAsks)
	}
}

func TestProjectInsights_RefusesWithoutInsightsRead(t *testing.T) {
	f := newFixture(t)
	f.perms.project = grants{}
	_, err := f.svc.Summary(t.Context(), f.actor, f.sc.ProjectID, 0, 50)
	wantError(t, err, 403, "")
	if _, found, _ := f.keys.LookupItem(t.Context(), "insights-cache:"+f.sc.ProjectID+":summary:0:50"); found {
		t.Fatal("a refused request cached a summary")
	}
}

func TestProjectInsights_RefusesOlderProjectVersions(t *testing.T) {
	f := newFixture(t)
	f.store.SetProjectVersion(f.sc.ProjectID, 2)
	_, err := f.svc.Calendar(t.Context(), f.actor, f.sc.ProjectID, 3, 2026)
	wantError(t, err, 400, "Project version not supported")
	_, err = f.svc.Counts(t.Context(), f.actor, "missing-project")
	wantError(t, err, 404, "Project with ID 'missing-project' not found during bot lookup. Are you sure you are using the correct project ID?")
}

func TestOrgInsights_PermissionIsCheckedBeforePlan(t *testing.T) {
	f := newFixture(t)
	f.perms.org = orgGrants{}
	f.plans.insights = false
	_, err := f.svc.UsageInsights(t.Context(), f.actor)
	wantError(t, err, 403, "")

	f.perms.org = orgGrants{"read": true}
	_, err = f.svc.UsageInsights(t.Context(), f.actor)
	wantError(t, err, 400, planMessage)
}

func TestCalendar_PadsTheMonthAndResolvesPaths(t *testing.T) {
	f := newFixture(t)
	folder := f.store.AddFolder(t, f.sc, f.sc.RootFolderID, "app")
	at := func(d time.Time) *time.Time { return &d }
	f.store.Rotations[f.sc.ProjectID] = []models.Rotation{
		{ID: "r-edge", Name: "edge", NextRotationAt: at(time.Date(2026, 2, 28, 6, 0, 0, 0, time.UTC)), FolderID: folder,
			EnvironmentSlug: "dev", SecretKeys: []string{"A"}, RotationStatus: "success"},
		{ID: "r-out", Name: "out", NextRotationAt: at(time.Date(2026, 2, 27, 6, 0, 0, 0, time.UTC)), FolderID: folder},
	}
	secretID := "s1"
	f.store.Reminders[f.sc.ProjectID] = []models.Reminder{
		{ID: "rem", SecretID: &secretID, SecretKey: "A", NextReminderDate: time.Date(2026, 4, 1, 20, 0, 0, 0, time.UTC),
			FolderID: f.sc.RootFolderID, EnvironmentSlug: "dev"},
	}
	got, err := f.svc.Calendar(t.Context(), f.actor, f.sc.ProjectID, 3, 2026)
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Rotations) != 1 || got.Rotations[0].ID != "r-edge" || got.Rotations[0].SecretPath != "/app" || *got.Rotations[0].RotationStatus != "success" {
		t.Fatalf("rotations = %+v", got.Rotations)
	}
	if len(got.Reminders) != 1 || got.Reminders[0].SecretPath != "/" || got.Reminders[0].Environment != "dev" {
		t.Fatalf("reminders = %+v", got.Reminders)
	}
	if _, found, _ := f.keys.LookupItem(t.Context(), "insights-cache:"+f.sc.ProjectID+":calendar:2026-3"); !found {
		t.Fatal("calendar was not cached under the TypeScript key")
	}
}

func TestAccessVolumeAndAuthMethods_LabelActors(t *testing.T) {
	f := newFixture(t)
	f.now = time.Now().Add(time.Minute)
	userID := f.store.AddUser(t, "Ada", "Lovelace")
	today := time.Now().UTC()
	f.store.AddEvent(t, f.sc, insightstest.Event{Type: "get-secret", Actor: "user",
		Metadata: map[string]any{"userId": userID, "email": "ada@example.com", "authMethod": "email"}, CreatedAt: today})
	f.store.AddEvent(t, f.sc, insightstest.Event{Type: "get-secret", Actor: "user",
		Metadata: map[string]any{"userId": userID, "email": "ada@example.com", "authMethod": "email"}, CreatedAt: today})
	for range 4 {
		f.store.AddEvent(t, f.sc, insightstest.Event{Type: "get-secrets", Actor: "identity",
			Metadata: map[string]any{"identityId": "identity-1", "name": "ci-bot", "authMethod": "universal-auth"}, CreatedAt: today})
	}

	volume, err := f.svc.AccessVolume(t.Context(), f.actor, f.sc.ProjectID)
	if err != nil {
		t.Fatal(err)
	}
	if len(volume.Days) != 7 {
		t.Fatalf("days = %d, want 7", len(volume.Days))
	}
	last := volume.Days[6]
	want := []service.AccessVolumeActor{{Name: "ci-bot", Type: "identity", Count: 4}, {Name: "Ada Lovelace", Type: "user", Count: 2}}
	if last.Date != today.Format(time.DateOnly) || last.Total != 6 || len(last.Actors) != 2 || last.Actors[0] != want[0] || last.Actors[1] != want[1] {
		t.Fatalf("today = %+v", last)
	}

	methods, err := f.svc.AuthMethodDistribution(t.Context(), f.actor, f.sc.ProjectID, 30)
	if err != nil {
		t.Fatal(err)
	}
	if len(methods.Methods) != 2 || methods.Methods[0] != (service.MethodCount{Method: "Universal Auth", Count: 4}) ||
		methods.Methods[1] != (service.MethodCount{Method: "Email", Count: 2}) {
		t.Fatalf("methods = %+v", methods.Methods)
	}
}

func TestProjectAnalytics_NotImplementedOverClickHouse(t *testing.T) {
	f := newFixture(t)
	f.deps.AuditLogsInClickHouse = true
	_, err := f.svc.AccessVolume(t.Context(), f.actor, f.sc.ProjectID)
	wantError(t, err, 501, "")
}

func TestSummary_SplitsRemindersAndListsStaleSecrets(t *testing.T) {
	f := newFixture(t)
	f.store.AddSecret(t, f.sc, insightstest.Secret{FolderID: f.sc.RootFolderID, Key: "OLD", UpdatedAt: f.now.AddDate(0, 0, -120)})
	f.store.AddSecret(t, f.sc, insightstest.Secret{FolderID: f.sc.RootFolderID, Key: "NEW", UpdatedAt: f.now})
	f.store.Reminders[f.sc.ProjectID] = []models.Reminder{
		{ID: "past", SecretKey: "A", NextReminderDate: f.now.AddDate(0, 0, -1), FolderID: f.sc.RootFolderID},
		{ID: "soon", SecretKey: "B", NextReminderDate: f.now.AddDate(0, 0, 2), FolderID: f.sc.RootFolderID},
	}
	f.store.Rotations[f.sc.ProjectID] = []models.Rotation{{ID: "bad", Name: "bad", RotationStatus: "failed", FolderID: f.sc.RootFolderID}}
	got, err := f.svc.Summary(t.Context(), f.actor, f.sc.ProjectID, 0, 50)
	if err != nil {
		t.Fatal(err)
	}
	if len(got.OverdueReminders) != 1 || got.OverdueReminders[0].SecretKey != "A" || len(got.UpcomingReminders) != 1 ||
		got.UpcomingReminders[0].SecretKey != "B" {
		t.Fatalf("reminders = %+v / %+v", got.OverdueReminders, got.UpcomingReminders)
	}
	if len(got.FailedRotations) != 1 || len(got.UpcomingRotations) != 0 {
		t.Fatalf("rotations = %+v / %+v", got.FailedRotations, got.UpcomingRotations)
	}
	if got.TotalStaleCount != 1 || len(got.StaleSecrets) != 1 || got.StaleSecrets[0].Key != "OLD" || got.StaleSecrets[0].SecretPath != "/" {
		t.Fatalf("stale = %+v (%d)", got.StaleSecrets, got.TotalStaleCount)
	}
}

func TestSecretsDuplication_SkipsReferencesAndUnindexedProjects(t *testing.T) {
	f := newFixture(t)
	for _, s := range []insightstest.Secret{
		{Key: "A", BlindIndex: "v1", EncryptedValue: []byte("enc:hunter2")}, {Key: "B", BlindIndex: "v1", EncryptedValue: []byte("enc:hunter2")},
		{Key: "C", BlindIndex: "v2", EncryptedValue: []byte("enc:${dev.DB_URL}")}, {Key: "D", BlindIndex: "v2", EncryptedValue: []byte("enc:${dev.DB_URL}")},
	} {
		s.FolderID = f.sc.RootFolderID
		f.store.AddSecret(t, f.sc, s)
	}
	got, ttl, err := f.svc.SecretsDuplication(t.Context(), f.actor, f.sc.ProjectID)
	if err != nil {
		t.Fatal(err)
	}
	if !got.SecretBlindIndexEnabled || len(got.Groups) != 1 || len(got.Groups[0].Secrets) != 2 || got.Groups[0].Secrets[0].Environment.Slug != "dev" {
		t.Fatalf("duplication = %+v", got)
	}
	if ttl <= 0 {
		t.Fatalf("remaining TTL = %d, want the cache TTL", ttl)
	}

	unindexed := f.store.NewProject(t, f.sc.OrgID, false)
	got, ttl, err = f.svc.SecretsDuplication(t.Context(), f.actor, unindexed.ProjectID)
	if err != nil || got.SecretBlindIndexEnabled || len(got.Groups) != 0 || ttl != -1 {
		t.Fatalf("unindexed = %+v, %d, %v", got, ttl, err)
	}
}

func TestCounts_HidesHoneyTokensWithoutPlanOrPermission(t *testing.T) {
	f := newFixture(t)
	f.store.HoneyTokens[f.sc.ProjectID] = 3
	f.store.AddFolder(t, f.sc, f.sc.RootFolderID, "a")
	got, err := f.svc.Counts(t.Context(), f.actor, f.sc.ProjectID)
	if err != nil || got.HoneyTokenCount == nil || *got.HoneyTokenCount != 3 || got.FolderCount != 1 {
		t.Fatalf("counts = %+v, %v", got, err)
	}
	f.perms.project = grants{"read:insights": true}
	got, err = f.svc.Counts(t.Context(), f.actor, f.sc.ProjectID)
	if err != nil || got.HoneyTokenCount != nil {
		t.Fatalf("without permission = %+v, %v", got, err)
	}

	g := newFixture(t)
	g.plans.honeyTokens = false
	g.store.HoneyTokens[g.sc.ProjectID] = 3
	got, err = g.svc.Counts(t.Context(), g.actor, g.sc.ProjectID)
	if err != nil || got.HoneyTokenCount != nil {
		t.Fatalf("without plan = %+v, %v", got, err)
	}
}

func warningsCatalog(n int) []models.ProjectWarning {
	out := make([]models.ProjectWarning, n)
	for i := range out {
		out[i] = models.ProjectWarning{ProjectID: fmt.Sprintf("p%04d", i), ProjectName: fmt.Sprintf("p%04d", i)}
	}
	return out
}

func TestProjectWarnings_ChunkPagination(t *testing.T) {
	cases := []struct {
		name          string
		offset, limit int
		wantCalls     []string
	}{
		{"inside the first chunk", 50, 20, []string{"0+1000"}},
		{"across a chunk boundary", 990, 20, []string{"0+1000", "1000+1000"}},
		{"starting on the second chunk", 1000, 20, []string{"1000+1000"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			catalog := warningsCatalog(2500)
			f.store.Warnings[f.sc.OrgID] = catalog
			got, err := f.svc.ProjectWarnings(t.Context(), f.actor, tc.offset, tc.limit)
			if err != nil {
				t.Fatal(err)
			}
			if fmt.Sprint(f.store.warningCalls) != fmt.Sprint(tc.wantCalls) {
				t.Fatalf("calls = %v, want %v", f.store.warningCalls, tc.wantCalls)
			}
			if got.Offset != tc.offset || got.Limit != tc.limit || len(got.Projects) != tc.limit || got.TotalProjects != 2500 {
				t.Fatalf("page = offset %d limit %d len %d total %d", got.Offset, got.Limit, len(got.Projects), got.TotalProjects)
			}
			for i, p := range got.Projects {
				if p.ProjectID != catalog[tc.offset+i].ProjectID {
					t.Fatalf("project %d = %s, want %s", i, p.ProjectID, catalog[tc.offset+i].ProjectID)
				}
			}
		})
	}
}

func TestOrgAnalytics_NeedClickHouse(t *testing.T) {
	f := newFixture(t)
	wantError(t, f.svc.OrgAccessVolume(t.Context(), f.actor), 400,
		"Secret access volume requires audit logs to be stored in ClickHouse, which is not enabled on this instance")
	wantError(t, f.svc.OrgAuthMethodDistribution(t.Context(), f.actor), 400,
		"Identity authentication method usage requires audit logs to be stored in ClickHouse, which is not enabled on this instance")
	f.deps.AuditLogsInClickHouse = true
	wantError(t, f.svc.OrgAccessVolume(t.Context(), f.actor), 501, "")
}

func TestStaticSecretsUsage_TwelveWeeksWithThePartialCurrentWeek(t *testing.T) {
	f := newFixture(t)
	f.store.Creations[f.sc.OrgID] = []time.Time{
		time.Date(2026, 3, 9, 1, 0, 0, 0, time.UTC), time.Date(2026, 3, 10, 1, 0, 0, 0, time.UTC),
		time.Date(2026, 3, 4, 1, 0, 0, 0, time.UTC), time.Date(2025, 1, 1, 1, 0, 0, 0, time.UTC),
	}
	got, err := f.svc.StaticSecretsUsage(t.Context(), f.actor)
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Weeks) != 12 || got.Weeks[11] != (service.WeekUsage{WeekStart: "2026-03-09", TotalSecrets: 2, IsPartial: true}) ||
		got.Weeks[10] != (service.WeekUsage{WeekStart: "2026-03-02", TotalSecrets: 1}) || got.Weeks[0].WeekStart != "2025-12-22" {
		t.Fatalf("weeks = %+v", got.Weeks)
	}
}

func TestOrgSecretsDuplication_RanksByBlastRadius(t *testing.T) {
	f := newFixture(t)
	sibling := f.store.NewProject(t, f.sc.OrgID, true)
	_, _, err := f.svc.OrgSecretsDuplication(t.Context(), f.actor)
	if err != nil {
		t.Fatal(err)
	}
	got, ttl, _ := f.svc.OrgSecretsDuplication(t.Context(), f.actor)
	if got.OrgWideSecretValueTrackingEnabled || len(got.Groups) != 0 || ttl != -1 {
		t.Fatalf("untracked org = %+v, %d", got, ttl)
	}

	f.store.SetOrgTracking(t, f.sc.OrgID, true)
	other := f.store.AddFolder(t, f.sc, f.sc.RootFolderID, "other")
	for _, s := range []struct {
		sc     insightstest.Scope
		folder string
		digest string
	}{{f.sc, f.sc.RootFolderID, "in-one"}, {f.sc, other, "in-one"}, {f.sc, f.sc.RootFolderID, "in-two"}, {sibling, sibling.RootFolderID, "in-two"}} {
		f.store.AddSecret(t, s.sc, insightstest.Secret{FolderID: s.folder, Key: s.digest, OrgBlindIndex: s.digest, EncryptedValue: []byte("enc:v")})
	}
	got, _, err = f.svc.OrgSecretsDuplication(t.Context(), f.actor)
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Groups) != 2 || got.Groups[0].ProjectCount != 2 || got.Groups[1].ProjectCount != 1 || got.Groups[1].LocationCount != 2 {
		t.Fatalf("groups = %+v", got.Groups)
	}
}

func TestSearchByValue(t *testing.T) {
	t.Run("refuses a caller without Search All Secret Values before reading anything", func(t *testing.T) {
		f := newFixture(t)
		f.perms.org = orgGrants{"read": true}
		_, err := f.svc.SearchByValue(t.Context(), f.actor, "hunter2")
		wantError(t, err, 403, "")
	})
	t.Run("refuses an org whose plan does not include insights", func(t *testing.T) {
		f := newFixture(t)
		f.plans.insights = false
		_, err := f.svc.SearchByValue(t.Context(), f.actor, "hunter2")
		wantError(t, err, 400, planMessage)
	})
	t.Run("refuses an org without value tracking", func(t *testing.T) {
		f := newFixture(t)
		_, err := f.svc.SearchByValue(t.Context(), f.actor, "hunter2")
		wantError(t, err, 400, "Enable org-wide secret value tracking for this organization before searching for a secret by its value")
	})
	t.Run("finds the value anywhere in the org by its org digest", func(t *testing.T) {
		f := newFixture(t)
		f.store.SetOrgTracking(t, f.sc.OrgID, true)
		folder := f.store.AddFolder(t, f.sc, f.sc.RootFolderID, "db")
		f.store.AddSecret(t, f.sc, insightstest.Secret{FolderID: folder, Key: "PASSWORD", OrgBlindIndex: "digest:hunter2"})
		f.store.AddSecret(t, f.sc, insightstest.Secret{FolderID: folder, Key: "OTHER", OrgBlindIndex: "digest:other"})
		got, err := f.svc.SearchByValue(t.Context(), f.actor, "hunter2")
		if err != nil || len(got) != 1 || got[0].Key != "PASSWORD" || got[0].SecretPath != "/db" || got[0].ProjectID != f.sc.ProjectID {
			t.Fatalf("matches = %+v, %v", got, err)
		}
		none, err := f.svc.SearchByValue(t.Context(), f.actor, "unused")
		if err != nil || none == nil || len(none) != 0 {
			t.Fatalf("no match = %#v, %v", none, err)
		}
	})
}
