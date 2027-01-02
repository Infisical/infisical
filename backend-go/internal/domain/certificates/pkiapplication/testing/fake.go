// Package pkiapplicationtest provides the in-memory Store and the contract every Store must pass.
package pkiapplicationtest

import (
	"context"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkiapplication/models"
	"github.com/infisical/api/internal/domain/certificates/pkiapplication/store"
)

type fakeMembership struct {
	id            uuid.UUID
	projectID     string
	applicationID uuid.UUID
	kind          store.ActorKind
	actorID       uuid.UUID
	role          string
	createdAt     time.Time
	updatedAt     time.Time
}

type fakeSync struct {
	id            string
	projectID     string
	applicationID *uuid.UUID
	name          string
	profileIDs    []string
}

type fakeAlert struct {
	projectID    string
	resourceType string
	alert        models.Alert
}

type fakeState struct {
	apps             map[uuid.UUID]models.Record
	links            map[uuid.UUID][]models.Profile
	profiles         map[uuid.UUID]fakeProfile
	memberships      []fakeMembership
	syncs            []fakeSync
	alerts           []fakeAlert
	projectOrgs      map[string]uuid.UUID
	certificateCount map[uuid.UUID]int
	orgMembers       []fakeActorMembership
	projectMembers   []fakeActorMembership
	groupMembers     []fakeGroupMember
	enrollment       fakeEnrollment
}

type fakeProfile struct {
	projectID   string
	slug        string
	description *string
}

// FakeStore is an in-memory store.Store for service tests. The Add* methods seed the rows of other
// domains it reads.
type FakeStore struct {
	mu    sync.Mutex
	state fakeState
	seq   int
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore {
	return &FakeStore{state: fakeState{
		apps: map[uuid.UUID]models.Record{}, links: map[uuid.UUID][]models.Profile{},
		profiles: map[uuid.UUID]fakeProfile{}, projectOrgs: map[string]uuid.UUID{}, certificateCount: map[uuid.UUID]int{},
		enrollment: newFakeEnrollment(),
	}}
}

// Snapshot saves the state; calling the result restores it. pgtx.NewInMemoryRunner uses it to roll
// back failed work.
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	saved := f.copyState()
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.state = saved
	}
}

func (f *FakeStore) copyState() fakeState {
	s := fakeState{
		apps: map[uuid.UUID]models.Record{}, links: map[uuid.UUID][]models.Profile{},
		profiles: map[uuid.UUID]fakeProfile{}, projectOrgs: map[string]uuid.UUID{}, certificateCount: map[uuid.UUID]int{},
		memberships:    append([]fakeMembership(nil), f.state.memberships...),
		syncs:          append([]fakeSync(nil), f.state.syncs...),
		alerts:         append([]fakeAlert(nil), f.state.alerts...),
		orgMembers:     append([]fakeActorMembership(nil), f.state.orgMembers...),
		projectMembers: append([]fakeActorMembership(nil), f.state.projectMembers...),
		groupMembers:   append([]fakeGroupMember(nil), f.state.groupMembers...),
		enrollment:     f.state.enrollment.copy(),
	}
	for k, v := range f.state.apps {
		s.apps[k] = v
	}
	for k, v := range f.state.links {
		s.links[k] = append([]models.Profile(nil), v...)
	}
	for k, v := range f.state.profiles {
		s.profiles[k] = v
	}
	for k, v := range f.state.projectOrgs {
		s.projectOrgs[k] = v
	}
	for k, v := range f.state.certificateCount {
		s.certificateCount[k] = v
	}
	return s
}

// AddProject records a Certificate Manager project of the organization.
func (f *FakeStore) AddProject(projectID string, orgID uuid.UUID) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.state.projectOrgs[projectID] = orgID
}

// AddCertificateProfile adds a certificate profile to the project and returns its id.
func (f *FakeStore) AddCertificateProfile(projectID, slug string) uuid.UUID {
	f.mu.Lock()
	defer f.mu.Unlock()
	id := uuid.New()
	f.state.profiles[id] = fakeProfile{projectID: projectID, slug: slug}
	return id
}

// AddSync adds a certificate sync of the application that filters on the profiles.
func (f *FakeStore) AddSync(projectID string, applicationID *uuid.UUID, name string, profileIDs ...string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	id := uuid.NewString()
	f.state.syncs = append(f.state.syncs, fakeSync{id: id, projectID: projectID, applicationID: applicationID, name: name, profileIDs: profileIDs})
	return id
}

// AddAlert adds an alert of the project.
func (f *FakeStore) AddAlert(projectID, resourceType string, condition map[string]any) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	id := uuid.NewString()
	f.state.alerts = append(f.state.alerts, fakeAlert{projectID: projectID, resourceType: resourceType, alert: models.Alert{ID: id, Condition: condition}})
	return id
}

// RemoveAlerts deletes alerts by id, as the alerting service does for the fake's callers.
func (f *FakeStore) RemoveAlerts(ids []string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	drop := map[string]bool{}
	for _, id := range ids {
		drop[id] = true
	}
	kept := f.state.alerts[:0]
	for _, a := range f.state.alerts {
		if !drop[a.alert.ID] {
			kept = append(kept, a)
		}
	}
	f.state.alerts = kept
}

// AlertIDs lists the alerts left.
func (f *FakeStore) AlertIDs() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	var ids []string
	for _, a := range f.state.alerts {
		ids = append(ids, a.alert.ID)
	}
	return ids
}

// MembershipCount counts the memberships on the application.
func (f *FakeStore) MembershipCount(applicationID uuid.UUID) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, m := range f.state.memberships {
		if m.applicationID == applicationID {
			n++
		}
	}
	return n
}

func (f *FakeStore) tick() time.Time {
	f.seq++
	return time.Unix(0, 0).Add(time.Duration(f.seq) * time.Millisecond)
}

func (f *FakeStore) nameTaken(rec models.Record) bool {
	for _, other := range f.state.apps {
		if other.ID != rec.ID && other.ProjectID == rec.ProjectID && other.Name == rec.Name {
			return true
		}
	}
	return false
}

func (f *FakeStore) Create(_ context.Context, app *models.Application) (*models.Application, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := app.Record()
	if f.nameTaken(rec) {
		return nil, store.ErrNameTaken
	}
	rec.CreatedAt = f.tick()
	rec.UpdatedAt = rec.CreatedAt
	f.state.apps[rec.ID] = rec
	return models.RestoreApplication(rec), nil
}

func (f *FakeStore) FindByID(_ context.Context, id uuid.UUID) (*models.Application, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if rec, ok := f.state.apps[id]; ok {
		return models.RestoreApplication(rec), nil
	}
	return nil, nil //nolint:nilnil // see store.Store
}

func (f *FakeStore) FindByName(_ context.Context, projectID, name string) (*models.Application, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, rec := range f.state.apps {
		if rec.ProjectID == projectID && rec.Name == name {
			return models.RestoreApplication(rec), nil
		}
	}
	return nil, nil //nolint:nilnil // see store.Store
}

func matchesSearch(rec models.Record, search string) bool {
	if search == "" {
		return true
	}
	needle := strings.ToLower(search)
	return strings.Contains(strings.ToLower(rec.Name), needle) ||
		(rec.Description != nil && strings.Contains(strings.ToLower(*rec.Description), needle))
}

func inIDs(id uuid.UUID, ids []uuid.UUID) bool {
	if ids == nil {
		return true
	}
	for _, candidate := range ids {
		if candidate == id {
			return true
		}
	}
	return false
}

func (f *FakeStore) matching(projectID, search string, ids []uuid.UUID) []models.Record {
	var found []models.Record
	for _, rec := range f.state.apps {
		if rec.ProjectID == projectID && matchesSearch(rec, search) && inIDs(rec.ID, ids) {
			found = append(found, rec)
		}
	}
	return found
}

func (f *FakeStore) memberCount(id uuid.UUID) int {
	n := 0
	for _, m := range f.state.memberships {
		if m.applicationID == id {
			n++
		}
	}
	return n
}

func (f *FakeStore) List(_ context.Context, projectID string, filter models.ListFilter) ([]models.ListItem, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var items []models.ListItem
	for _, rec := range f.matching(projectID, filter.Search, filter.ApplicationIDs) {
		items = append(items, models.ListItem{
			Application: rec, ProfileCount: len(f.state.links[rec.ID]), MemberCount: f.memberCount(rec.ID),
			CertificateCount: f.state.certificateCount[rec.ID],
		})
	}
	key := func(item models.ListItem) (int, string, time.Time) {
		switch filter.OrderBy {
		case models.OrderByName:
			return 0, item.Application.Name, time.Time{}
		case models.OrderByProfileCount:
			return item.ProfileCount, "", time.Time{}
		case models.OrderByMemberCount:
			return item.MemberCount, "", time.Time{}
		case models.OrderByCertificateCount:
			return item.CertificateCount, "", time.Time{}
		case models.OrderByCreatedAt:
		}
		return 0, "", item.Application.CreatedAt
	}
	sort.Slice(items, func(i, j int) bool {
		ni, si, ti := key(items[i])
		nj, sj, tj := key(items[j])
		var less bool
		switch {
		case ni != nj:
			less = ni < nj
		case si != sj:
			less = si < sj
		case !ti.Equal(tj):
			less = ti.Before(tj)
		default:
			less = items[i].Application.ID.String() < items[j].Application.ID.String()
		}
		if filter.OrderDirection == models.Ascending {
			return less
		}
		return !less
	})
	if filter.Offset >= len(items) {
		return []models.ListItem{}, nil
	}
	items = items[filter.Offset:]
	if filter.Limit < len(items) {
		items = items[:filter.Limit]
	}
	return items, nil
}

func (f *FakeStore) Count(_ context.Context, projectID, search string, applicationIDs []uuid.UUID) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.matching(projectID, search, applicationIDs)), nil
}

func (f *FakeStore) CountInOrgTree(_ context.Context, orgID uuid.UUID) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, rec := range f.state.apps {
		if f.state.projectOrgs[rec.ProjectID] == orgID {
			n++
		}
	}
	return n, nil
}

func (f *FakeStore) Save(_ context.Context, app *models.Application) (*models.Application, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := app.Record()
	stored, ok := f.state.apps[rec.ID]
	if !ok {
		return nil, nil //nolint:nilnil // see store.Store
	}
	if f.nameTaken(rec) {
		return nil, store.ErrNameTaken
	}
	stored.Name, stored.Description, stored.UpdatedAt = rec.Name, rec.Description, f.tick()
	f.state.apps[rec.ID] = stored
	return models.RestoreApplication(stored), nil
}

func (f *FakeStore) Delete(_ context.Context, id uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.state.apps, id)
	delete(f.state.links, id)
	return nil
}

func (f *FakeStore) LockForDelete(context.Context, string) error { return nil }

func (f *FakeStore) LockByID(context.Context, uuid.UUID) error { return nil }

func (f *FakeStore) FindLiveIDs(_ context.Context, projectID string, ids []string) ([]string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var live []string
	for _, raw := range ids {
		id, err := uuid.Parse(raw)
		if err != nil {
			continue
		}
		if rec, ok := f.state.apps[id]; ok && rec.ProjectID == projectID {
			live = append(live, id.String())
		}
	}
	return live, nil
}

func (f *FakeStore) ListProfiles(_ context.Context, applicationID uuid.UUID) ([]models.Profile, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	links := append([]models.Profile{}, f.state.links[applicationID]...)
	sort.SliceStable(links, func(i, j int) bool { return links[i].CreatedAt.After(links[j].CreatedAt) })
	for i := range links {
		profile := f.state.profiles[links[i].ProfileID]
		links[i].ProfileSlug, links[i].ProfileDescription = profile.slug, profile.description
	}
	return links, nil
}

func (f *FakeStore) HasProfile(_ context.Context, applicationID, profileID uuid.UUID) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, link := range f.state.links[applicationID] {
		if link.ProfileID == profileID {
			return true, nil
		}
	}
	return false, nil
}

func (f *FakeStore) AttachProfiles(_ context.Context, applicationID uuid.UUID, profileIDs []uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	now := f.tick()
	for _, id := range profileIDs {
		f.state.links[applicationID] = append(f.state.links[applicationID], models.Profile{
			LinkID: uuid.New(), ApplicationID: applicationID, ProfileID: id, CreatedAt: now, UpdatedAt: now,
		})
	}
	return nil
}

func (f *FakeStore) DetachProfile(_ context.Context, applicationID, profileID uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	kept := []models.Profile{}
	for _, link := range f.state.links[applicationID] {
		if link.ProfileID != profileID {
			kept = append(kept, link)
		}
	}
	f.state.links[applicationID] = kept
	return nil
}

func (f *FakeStore) FindProjectProfiles(_ context.Context, projectID string, ids []uuid.UUID) ([]models.CertificateProfile, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	seen := map[uuid.UUID]bool{}
	var found []models.CertificateProfile
	for _, id := range ids {
		if profile, ok := f.state.profiles[id]; ok && profile.projectID == projectID && !seen[id] {
			seen[id] = true
			found = append(found, models.CertificateProfile{ID: id, Slug: profile.slug})
		}
	}
	return found, nil
}

func (f *FakeStore) AddCreatorMembership(_ context.Context, m store.CreatorMembership) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.state.memberships = append(f.state.memberships, fakeMembership{
		id: uuid.New(), projectID: m.ProjectID, applicationID: m.ApplicationID, kind: m.ActorKind, actorID: m.ActorID,
		role: models.RoleAdmin, createdAt: f.tick(), updatedAt: f.tick(),
	})
	return nil
}

func (f *FakeStore) DeleteMemberships(_ context.Context, applicationID uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	kept := []fakeMembership{}
	for _, m := range f.state.memberships {
		if m.applicationID != applicationID {
			kept = append(kept, m)
		}
	}
	f.state.memberships = kept
	return nil
}

func (f *FakeStore) MemberApplicationIDs(_ context.Context, projectID string, kind store.ActorKind, actorID uuid.UUID) ([]uuid.UUID, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var ids []uuid.UUID
	for _, m := range f.state.memberships {
		if m.projectID == projectID && m.kind == kind && m.actorID == actorID {
			ids = append(ids, m.applicationID)
		}
	}
	return ids, nil
}

func (f *FakeStore) ApplicationSyncs(_ context.Context, applicationID uuid.UUID) ([]models.CertificateSync, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var syncs []models.CertificateSync
	for _, s := range f.state.syncs {
		if s.applicationID != nil && *s.applicationID == applicationID {
			syncs = append(syncs, models.CertificateSync{Name: s.name, ProfileIDs: s.profileIDs})
		}
	}
	return syncs, nil
}

func (f *FakeStore) ProjectSyncs(_ context.Context, projectID string, applicationID *uuid.UUID, syncIDs []string) ([]models.SyncRef, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	wanted := map[string]bool{}
	for _, id := range syncIDs {
		wanted[strings.ToLower(id)] = true
	}
	var refs []models.SyncRef
	for _, s := range f.state.syncs {
		if s.projectID != projectID || (applicationID != nil && (s.applicationID == nil || *s.applicationID != *applicationID)) {
			continue
		}
		if syncIDs != nil && !wanted[s.id] {
			continue
		}
		ref := models.SyncRef{ID: s.id}
		if s.applicationID != nil {
			app := s.applicationID.String()
			ref.ApplicationID = &app
		}
		refs = append(refs, ref)
	}
	return refs, nil
}

func (f *FakeStore) ListAlertsForUpdate(_ context.Context, projectID, resourceType string) ([]models.Alert, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var alerts []models.Alert
	for _, a := range f.state.alerts {
		if a.projectID == projectID && a.resourceType == resourceType {
			alerts = append(alerts, a.alert)
		}
	}
	return alerts, nil
}
