// Package insightstest holds the in-memory insights store and its contract.
package insightstest

import (
	"context"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/insights/models"
	"github.com/infisical/api/internal/domain/secretsmanager/insights/store"
)

type fakeEnv struct {
	projectID, slug, name string
}

type fakeFolder struct {
	envID    string
	parentID string
	name     string
}

type fakeSecret struct {
	Secret
	id string
}

type fakeEvent struct {
	Event
	orgID, projectID string
}

// FakeStore is the in-memory Store. The fields below the mutex hold what the contract cannot seed
// through SQL the tests care about; set them before use.
type FakeStore struct {
	mu sync.Mutex

	orgs     map[string]bool
	projects map[string]models.Project
	envs     map[string]fakeEnv
	folders  map[string]fakeFolder
	secrets  []fakeSecret
	users    []models.User
	events   []fakeEvent

	Rotations         map[string][]models.Rotation
	Reminders         map[string][]models.Reminder
	DynamicSecrets    map[string]int
	HoneyTokens       map[string]int
	ActiveLeases      map[string]int
	ProjectUsers      map[string]int
	ProjectIdentities map[string]int
	Warnings          map[string][]models.ProjectWarning
	Creations         map[string][]time.Time
}

func NewFakeStore() *FakeStore {
	return &FakeStore{
		orgs: map[string]bool{}, projects: map[string]models.Project{}, envs: map[string]fakeEnv{}, folders: map[string]fakeFolder{},
		Rotations: map[string][]models.Rotation{}, Reminders: map[string][]models.Reminder{}, DynamicSecrets: map[string]int{},
		HoneyTokens: map[string]int{}, ActiveLeases: map[string]int{}, ProjectUsers: map[string]int{},
		ProjectIdentities: map[string]int{}, Warnings: map[string][]models.ProjectWarning{}, Creations: map[string][]time.Time{},
	}
}

var _ store.Store = (*FakeStore)(nil)

// Seeder adds rows a contract case reads. Both the fake and the Postgres test implement it.
type Seeder interface {
	// NewProject creates a project in orgID, or in a fresh org when orgID is empty.
	NewProject(t TB, orgID string, blindIndexEnabled bool) Scope
	AddFolder(t TB, sc Scope, parentID, name string) string
	AddSecret(t TB, sc Scope, s Secret)
	SetOrgTracking(t TB, orgID string, enabled bool)
	AddUser(t TB, firstName, lastName string) string
	AddEvent(t TB, sc Scope, e Event)
}

// TB is the part of testing.TB a seeder uses.
type TB interface {
	Helper()
	Fatal(args ...any)
}

// Scope is a fresh Secret Manager v3 project, its org, and its "dev" environment's root folder.
type Scope struct {
	OrgID        string
	ProjectID    string
	ProjectName  string
	EnvID        string
	RootFolderID string
}

// Secret is a secret to seed. An empty UpdatedAt is now.
type Secret struct {
	FolderID       string
	Key            string
	UpdatedAt      time.Time
	EncryptedValue []byte
	BlindIndex     string
	OrgBlindIndex  string
	Personal       bool
}

// Event is an audit log row to seed.
type Event struct {
	Type      string
	Actor     string
	Metadata  map[string]any
	CreatedAt time.Time
}

func (f *FakeStore) NewProject(_ TB, orgID string, blindIndexEnabled bool) Scope {
	f.mu.Lock()
	defer f.mu.Unlock()
	if orgID == "" {
		orgID = uuid.NewString()
		f.orgs[orgID] = false
	}
	sc := Scope{OrgID: orgID, ProjectID: uuid.NewString(), EnvID: uuid.NewString(), RootFolderID: uuid.NewString()}
	sc.ProjectName = "project-" + sc.ProjectID[:8]
	f.projects[sc.ProjectID] = models.Project{ID: sc.ProjectID, OrgID: sc.OrgID, Type: "secret-manager", Version: 3,
		SecretBlindIndexEnabled: blindIndexEnabled}
	f.envs[sc.EnvID] = fakeEnv{projectID: sc.ProjectID, slug: "dev", name: "Development"}
	f.folders[sc.RootFolderID] = fakeFolder{envID: sc.EnvID, name: "root"}
	return sc
}

func (f *FakeStore) AddFolder(_ TB, sc Scope, parentID, name string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	id := uuid.NewString()
	f.folders[id] = fakeFolder{envID: sc.EnvID, parentID: parentID, name: name}
	return id
}

func (f *FakeStore) AddSecret(_ TB, _ Scope, s Secret) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if s.UpdatedAt.IsZero() {
		s.UpdatedAt = time.Now()
	}
	f.secrets = append(f.secrets, fakeSecret{Secret: s, id: uuid.NewString()})
}

func (f *FakeStore) SetOrgTracking(_ TB, orgID string, enabled bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.orgs[orgID] = enabled
}

// SetProjectVersion changes a seeded project's version.
func (f *FakeStore) SetProjectVersion(projectID string, version int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	p := f.projects[projectID]
	p.Version = version
	f.projects[projectID] = p
}

func (f *FakeStore) AddUser(_ TB, firstName, lastName string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	id := uuid.NewString()
	f.users = append(f.users, models.User{ID: id, FirstName: &firstName, LastName: &lastName, Username: id})
	return id
}

func (f *FakeStore) AddEvent(_ TB, sc Scope, e Event) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.events = append(f.events, fakeEvent{Event: e, orgID: sc.OrgID, projectID: sc.ProjectID})
}

func (f *FakeStore) FindProject(_ context.Context, projectID string) (*models.Project, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	p, ok := f.projects[projectID]
	if !ok {
		return nil, nil
	}
	return &p, nil
}

func (f *FakeStore) FindOrgSecretValueTracking(_ context.Context, orgID string) (bool, bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	enabled, ok := f.orgs[orgID]
	return ok, enabled, nil
}

func (f *FakeStore) FindUsers(_ context.Context, ids []string) ([]models.User, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []models.User
	for _, u := range f.users {
		for _, id := range ids {
			if u.ID == id {
				out = append(out, u)
			}
		}
	}
	return out, nil
}

func (f *FakeStore) FindRotationsDue(_ context.Context, projectID string, start, end time.Time) ([]models.Rotation, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []models.Rotation
	for _, r := range f.Rotations[projectID] {
		if r.NextRotationAt != nil && !r.NextRotationAt.Before(start) && !r.NextRotationAt.After(end) {
			out = append(out, r)
		}
	}
	return out, nil
}

func (f *FakeStore) FindRotations(_ context.Context, projectID string) ([]models.Rotation, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]models.Rotation{}, f.Rotations[projectID]...), nil
}

func (f *FakeStore) FindRemindersDue(_ context.Context, projectID string, start, end time.Time) ([]models.Reminder, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []models.Reminder
	for _, r := range f.Reminders[projectID] {
		if !r.NextReminderDate.Before(start) && !r.NextReminderDate.After(end) {
			out = append(out, r)
		}
	}
	return out, nil
}

// folderPath walks up to the environment root; callers hold the lock.
func (f *FakeStore) folderPath(id string) string {
	var names []string
	for folder, ok := f.folders[id]; ok && folder.parentID != ""; folder, ok = f.folders[folder.parentID] {
		names = append([]string{folder.name}, names...)
	}
	return "/" + strings.Join(names, "/")
}

func (f *FakeStore) FolderPaths(_ context.Context, projectID string, folderIDs []string) (map[string]string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := map[string]string{}
	for _, id := range folderIDs {
		if folder, ok := f.folders[id]; ok && f.envs[folder.envID].projectID == projectID {
			out[id] = f.folderPath(id)
		}
	}
	return out, nil
}

// shared lists the project's non-personal secrets with their environment; callers hold the lock.
func (f *FakeStore) shared(projectID string) []fakeSecret {
	var out []fakeSecret
	for _, s := range f.secrets {
		if !s.Personal && f.envs[f.folders[s.FolderID].envID].projectID == projectID {
			out = append(out, s)
		}
	}
	return out
}

func (f *FakeStore) stale(projectID string, before time.Time) []fakeSecret {
	var out []fakeSecret
	for _, s := range f.shared(projectID) {
		if s.UpdatedAt.Before(before) {
			out = append(out, s)
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].UpdatedAt.Before(out[j].UpdatedAt) })
	return out
}

func (f *FakeStore) FindStaleSecrets(_ context.Context, projectID string, before time.Time, offset, limit int) ([]models.StaleSecret, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	all := f.stale(projectID, before)
	var out []models.StaleSecret
	for i := offset; i < len(all) && i < offset+limit; i++ {
		s := all[i]
		out = append(out, models.StaleSecret{Key: s.Key, UpdatedAt: s.UpdatedAt, FolderID: s.FolderID,
			EnvironmentSlug: f.envs[f.folders[s.FolderID].envID].slug})
	}
	return out, nil
}

func (f *FakeStore) CountStaleSecrets(_ context.Context, projectID string, before time.Time) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.stale(projectID, before)), nil
}

func (f *FakeStore) group(secrets []fakeSecret, digest func(fakeSecret) string) []models.DuplicateGroup {
	byDigest := map[string][]models.DuplicateSecret{}
	for _, s := range secrets {
		d := digest(s)
		if d == "" {
			continue
		}
		env := f.envs[f.folders[s.FolderID].envID]
		p := f.projects[env.projectID]
		byDigest[d] = append(byDigest[d], models.DuplicateSecret{Key: s.Key, FolderID: s.FolderID, EncryptedValue: s.EncryptedValue,
			EnvironmentSlug: env.slug, EnvironmentName: env.name, ProjectID: p.ID, ProjectName: "project-" + p.ID[:8]})
	}
	digests := make([]string, 0, len(byDigest))
	for d, group := range byDigest {
		if len(group) > 1 {
			digests = append(digests, d)
		}
	}
	sort.Strings(digests)
	out := make([]models.DuplicateGroup, 0, len(digests))
	for _, d := range digests {
		out = append(out, models.DuplicateGroup{Secrets: byDigest[d]})
	}
	return out
}

func (f *FakeStore) FindDuplicateGroups(_ context.Context, projectID string) ([]models.DuplicateGroup, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.group(f.shared(projectID), func(s fakeSecret) string { return s.BlindIndex }), nil
}

func (f *FakeStore) orgShared(orgID string) []fakeSecret {
	var out []fakeSecret
	for id, p := range f.projects {
		if p.OrgID == orgID {
			out = append(out, f.shared(id)...)
		}
	}
	return out
}

func (f *FakeStore) FindOrgDuplicateGroups(_ context.Context, orgID string) ([]models.DuplicateGroup, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.group(f.orgShared(orgID), func(s fakeSecret) string { return s.OrgBlindIndex }), nil
}

func (f *FakeStore) FindSecretsByOrgDigest(_ context.Context, orgID, digest string, limit int) ([]models.ValueMatch, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []models.ValueMatch
	for _, s := range f.orgShared(orgID) {
		if s.OrgBlindIndex != digest || len(out) == limit {
			continue
		}
		env := f.envs[f.folders[s.FolderID].envID]
		out = append(out, models.ValueMatch{ID: s.id, Key: s.Key, FolderID: s.FolderID, EnvironmentSlug: env.slug,
			EnvironmentName: env.name, ProjectID: env.projectID, ProjectName: "project-" + env.projectID[:8]})
	}
	return out, nil
}

func (f *FakeStore) CountSecrets(_ context.Context, projectID string) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.shared(projectID)), nil
}

func (f *FakeStore) CountFolders(_ context.Context, projectID string) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, folder := range f.folders {
		if folder.parentID != "" && f.envs[folder.envID].projectID == projectID {
			n++
		}
	}
	return n, nil
}

func (f *FakeStore) count(m map[string]int, key string) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return m[key], nil
}

func (f *FakeStore) CountDynamicSecrets(_ context.Context, projectID string) (int, error) {
	return f.count(f.DynamicSecrets, projectID)
}

func (f *FakeStore) CountRotations(_ context.Context, projectID string) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.Rotations[projectID]), nil
}

func (f *FakeStore) CountHoneyTokens(_ context.Context, projectID string) (int, error) {
	return f.count(f.HoneyTokens, projectID)
}

func (f *FakeStore) CountActiveLeases(_ context.Context, orgID string) (int, error) {
	return f.count(f.ActiveLeases, orgID)
}

func (f *FakeStore) CountProjectUsers(_ context.Context, orgID string) (int, error) {
	return f.count(f.ProjectUsers, orgID)
}

func (f *FakeStore) CountProjectIdentities(_ context.Context, orgID string) (int, error) {
	return f.count(f.ProjectIdentities, orgID)
}

func (f *FakeStore) FindProjectWarnings(_ context.Context, orgID string, _ time.Time, offset, limit int, onlyWithIssues bool) (models.ProjectWarnings, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var all []models.ProjectWarning
	for _, w := range f.Warnings[orgID] {
		if !onlyWithIssues || w.SeverityScore > 0 {
			all = append(all, w)
		}
	}
	out := models.ProjectWarnings{Projects: []models.ProjectWarning{}, TotalProjects: len(all)}
	for i, w := range all {
		if w.SeverityScore > 0 {
			out.ProjectsWithIssues++
		}
		if i >= offset && i < offset+limit {
			out.Projects = append(out.Projects, w)
		}
	}
	if len(out.Projects) == 0 {
		out.TotalProjects, out.ProjectsWithIssues = 0, 0
	}
	return out, nil
}

func weekStart(t time.Time) string {
	day := time.Date(t.UTC().Year(), t.UTC().Month(), t.UTC().Day(), 0, 0, 0, 0, time.UTC)
	return day.AddDate(0, 0, -((int(day.Weekday()) + 6) % 7)).Format(time.DateOnly)
}

func (f *FakeStore) FindSecretCreationsByWeek(_ context.Context, orgID string, from, before time.Time) ([]models.WeekCount, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	counts := map[string]int{}
	for _, c := range f.Creations[orgID] {
		if !c.Before(from) && c.Before(before) {
			counts[weekStart(c)]++
		}
	}
	var out []models.WeekCount
	for w, n := range counts {
		out = append(out, models.WeekCount{WeekStart: w, Count: n})
	}
	return out, nil
}

func (f *FakeStore) CountSecretCreations(_ context.Context, orgID string, from time.Time) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, c := range f.Creations[orgID] {
		if !c.Before(from) {
			n++
		}
	}
	return n, nil
}

func (f *FakeStore) matching(q store.EventQuery) []fakeEvent {
	var out []fakeEvent
	for _, e := range f.events {
		if e.orgID != q.OrgID || e.projectID != q.ProjectID || e.CreatedAt.Before(q.Start) || !e.CreatedAt.Before(q.End) {
			continue
		}
		for _, typ := range q.EventTypes {
			if typ == e.Type {
				out = append(out, e)
				break
			}
		}
	}
	return out
}

func (f *FakeStore) CountProjectEventsByDateAndActor(_ context.Context, q store.EventQuery) ([]models.EventCount, error) {
	return f.countEvents(q, true), nil
}

func (f *FakeStore) CountProjectEventsByActor(_ context.Context, q store.EventQuery) ([]models.EventCount, error) {
	return f.countEvents(q, false), nil
}

func (f *FakeStore) countEvents(q store.EventQuery, byDate bool) []models.EventCount {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []models.EventCount
	index := map[string]int{}
	for _, e := range f.matching(q) {
		date := ""
		if byDate {
			date = e.CreatedAt.UTC().Format(time.DateOnly)
		}
		key := date + "|" + e.Actor + "|" + canonical(e.Metadata)
		if i, ok := index[key]; ok {
			out[i].Count++
			continue
		}
		index[key] = len(out)
		out = append(out, models.EventCount{Date: date, Actor: e.Actor, ActorMetadata: e.Metadata, Count: 1})
	}
	return out
}

func canonical(m map[string]any) string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var b strings.Builder
	for _, k := range keys {
		b.WriteString(k)
		b.WriteString("=")
		if v, ok := m[k].(string); ok {
			b.WriteString(v)
		}
		b.WriteString(";")
	}
	return b.String()
}
