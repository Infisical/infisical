// Package pamsessiontest provides the in-memory session and chunk stores and the contract every
// store must pass.
package pamsessiontest

import (
	"context"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/pamsession/models"
	"github.com/infisical/api/internal/domain/pam/pamsession/store"
)

// FakeStore is an in-memory store.Store. The rows it joins in Postgres (projects, accounts,
// gateways) are registered with the Add* methods.
type FakeStore struct {
	mu       sync.Mutex
	sessions map[uuid.UUID]models.Record
	projects map[string]uuid.UUID
	accounts map[uuid.UUID]fakeAccount
	gateways map[uuid.UUID]fakeGateway
	seq      int
}

type fakeAccount struct {
	folderID          uuid.UUID
	recordsToPostgres bool
}

type fakeGateway struct {
	name       string
	identityID *uuid.UUID
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore {
	return &FakeStore{
		sessions: map[uuid.UUID]models.Record{}, projects: map[string]uuid.UUID{},
		accounts: map[uuid.UUID]fakeAccount{}, gateways: map[uuid.UUID]fakeGateway{},
	}
}

// AddProject registers a PAM project under a root org.
func (f *FakeStore) AddProject(projectID string, rootOrgID uuid.UUID) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.projects[projectID] = rootOrgID
}

// AddAccount registers an account in a folder and whether its recordings land in Postgres.
func (f *FakeStore) AddAccount(accountID, folderID uuid.UUID, recordsToPostgres bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.accounts[accountID] = fakeAccount{folderID: folderID, recordsToPostgres: recordsToPostgres}
}

// AddGateway registers a gateway's name and identity.
func (f *FakeStore) AddGateway(id uuid.UUID, name string, identityID *uuid.UUID) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.gateways[id] = fakeGateway{name: name, identityID: identityID}
}

// Put stores a session as is, for tests that need a specific state.
func (f *FakeStore) Put(rec models.Record) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if rec.CreatedAt.IsZero() {
		rec.CreatedAt = f.tick()
		rec.UpdatedAt = rec.CreatedAt
	}
	f.sessions[rec.ID] = rec
}

// Get returns the stored session, for assertions.
func (f *FakeStore) Get(id uuid.UUID) (models.Record, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.sessions[id]
	return rec, ok
}

// Snapshot copies the state; the returned func restores it (for pgtx.NewInMemoryRunner).
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	saved := make(map[uuid.UUID]models.Record, len(f.sessions))
	for k, v := range f.sessions {
		saved[k] = v
	}
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.sessions = saved
	}
}

// tick returns strictly increasing times so creation order is stable without sleeping.
func (f *FakeStore) tick() time.Time {
	f.seq++
	return time.Now().Add(time.Duration(f.seq) * time.Millisecond)
}

func (f *FakeStore) Create(_ context.Context, session *models.Session) (*models.Session, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := session.Record()
	rec.CreatedAt = f.tick()
	rec.UpdatedAt = rec.CreatedAt
	f.sessions[rec.ID] = rec
	return models.Restore(rec), nil
}

func (f *FakeStore) listed(rec models.Record, withFolder bool) models.Listed {
	l := models.Listed{Session: models.Restore(rec)}
	if rec.GatewayID != nil {
		if g, ok := f.gateways[*rec.GatewayID]; ok {
			name := g.name
			l.GatewayName, l.GatewayIdentityID = &name, g.identityID
		}
	}
	if withFolder && rec.AccountID != nil {
		if a, ok := f.accounts[*rec.AccountID]; ok {
			folder := a.folderID
			l.FolderID = &folder
		}
	}
	return l
}

func (f *FakeStore) FindByID(_ context.Context, id uuid.UUID) (*models.Listed, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.sessions[id]
	if !ok {
		return nil, nil //nolint:nilnil // see store.Store
	}
	l := f.listed(rec, false)
	return &l, nil
}

func (f *FakeStore) FindByIDFromPrimary(_ context.Context, id uuid.UUID) (*models.Session, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if rec, ok := f.sessions[id]; ok {
		return models.Restore(rec), nil
	}
	return nil, nil //nolint:nilnil // see store.Store
}

func (f *FakeStore) ListAccessible(_ context.Context, projectID string, fl store.ListFilter) ([]models.Listed, int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	matches := []models.Record{}
	for _, rec := range f.sessions {
		if rec.ProjectID != projectID || !f.visible(rec, fl) || !matchesSearch(rec, fl.Search) {
			continue
		}
		if fl.Status != nil && rec.Status != *fl.Status {
			continue
		}
		matches = append(matches, rec)
	}
	sort.Slice(matches, func(i, j int) bool { return matches[i].CreatedAt.After(matches[j].CreatedAt) })
	total := len(matches)
	matches = matches[min(fl.Offset, len(matches)):]
	if fl.Limit > 0 && len(matches) > fl.Limit {
		matches = matches[:fl.Limit]
	}
	out := make([]models.Listed, 0, len(matches))
	for _, rec := range matches {
		out = append(out, f.listed(rec, true))
	}
	return out, total, nil
}

func (f *FakeStore) visible(rec models.Record, fl store.ListFilter) bool {
	if rec.AccountID == nil {
		return fl.IncludeOrphaned
	}
	if slices.Contains(fl.AccountIDs, *rec.AccountID) {
		return true
	}
	a, ok := f.accounts[*rec.AccountID]
	return ok && slices.Contains(fl.FolderIDs, a.folderID)
}

func matchesSearch(rec models.Record, search string) bool {
	if search == "" {
		return true
	}
	term := strings.ToLower(search)
	fields := []string{rec.AccountName, rec.ActorName, rec.ActorEmail}
	if rec.FolderName != nil {
		fields = append(fields, *rec.FolderName)
	}
	for _, field := range fields {
		if strings.Contains(strings.ToLower(field), term) {
			return true
		}
	}
	return false
}

func (f *FakeStore) ListLiveByOrgsAndUsers(_ context.Context, orgIDs, userIDs []uuid.UUID) ([]*models.Session, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []*models.Session{}
	for _, rec := range f.sessions {
		org, ok := f.projects[rec.ProjectID]
		if ok && slices.Contains(orgIDs, org) && rec.UserID != nil && slices.Contains(userIDs, *rec.UserID) &&
			slices.Contains(models.LiveStatuses, rec.Status) {
			out = append(out, models.Restore(rec))
		}
	}
	return out, nil
}

func (f *FakeStore) Activate(_ context.Context, id uuid.UUID) (*models.Session, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.sessions[id]
	if !ok || rec.Status != models.StatusStarting {
		return nil, nil //nolint:nilnil // see store.Store
	}
	now := time.Now()
	rec.Status, rec.StartedAt, rec.UpdatedAt = models.StatusActive, &now, now
	f.sessions[id] = rec
	return models.Restore(rec), nil
}

func (f *FakeStore) Delete(_ context.Context, id uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.sessions, id)
	return nil
}

func (f *FakeStore) End(_ context.Context, id uuid.UUID) (*models.Session, error) {
	return f.finish(id, models.StatusEnded)
}

func (f *FakeStore) Terminate(_ context.Context, id uuid.UUID) (*models.Session, error) {
	return f.finish(id, models.StatusTerminated)
}

func (f *FakeStore) finish(id uuid.UUID, status models.Status) (*models.Session, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.sessions[id]
	if !ok || !slices.Contains(models.LiveStatuses, rec.Status) {
		return nil, nil //nolint:nilnil // see store.Store
	}
	now := time.Now()
	rec.Status, rec.EndedAt, rec.UpdatedAt = status, &now, now
	f.sessions[id] = rec
	return models.Restore(rec), nil
}

func (f *FakeStore) ClaimRecordingSecrets(_ context.Context, id uuid.UUID, key, hash []byte) ([]byte, bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.sessions[id]
	if !ok {
		return nil, false, nil
	}
	if rec.EncryptedSessionKey == nil {
		rec.EncryptedSessionKey, rec.GatewayUploadTokenHash = key, hash
		f.sessions[id] = rec
	}
	return rec.EncryptedSessionKey, true, nil
}

func isWeb(rec models.Record) bool {
	return rec.AccessMethod != nil && *rec.AccessMethod == string(models.AccessMethodWeb)
}

func (f *FakeStore) CountLiveWebSessions(_ context.Context, userID uuid.UUID, projectID string) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, rec := range f.sessions {
		if rec.UserID != nil && *rec.UserID == userID && rec.ProjectID == projectID && isWeb(rec) &&
			slices.Contains(models.LiveStatuses, rec.Status) {
			n++
		}
	}
	return n, nil
}

func (f *FakeStore) EndExpiredWebSessions(_ context.Context, userID uuid.UUID, projectID string) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	now := time.Now()
	n := 0
	for id, rec := range f.sessions {
		if rec.UserID != nil && *rec.UserID == userID && rec.ProjectID == projectID && isWeb(rec) &&
			slices.Contains(models.LiveStatuses, rec.Status) && rec.ExpiresAt.Before(now) {
			rec.Status, rec.EndedAt, rec.UpdatedAt = models.StatusEnded, &now, now
			f.sessions[id] = rec
			n++
		}
	}
	return n, nil
}

func (f *FakeStore) liveInTree(rec models.Record, rootOrgID uuid.UUID) bool {
	org, ok := f.projects[rec.ProjectID]
	return ok && org == rootOrgID && models.Restore(rec).IsLive(time.Now())
}

func (f *FakeStore) CountLiveCLISessionsForOwner(_ context.Context, owner models.Owner, rootOrgID uuid.UUID) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, rec := range f.sessions {
		cli := rec.AccessMethod != nil && *rec.AccessMethod == string(models.AccessMethodCLI)
		if cli && f.liveInTree(rec, rootOrgID) && models.Restore(rec).IsOwnedBy(owner.Kind, owner.ID) {
			n++
		}
	}
	return n, nil
}

func (f *FakeStore) CountLivePostgresRecordingInOrgTree(_ context.Context, rootOrgID uuid.UUID) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, rec := range f.sessions {
		if rec.GatewayID == nil || !f.liveInTree(rec, rootOrgID) {
			continue
		}
		account, known := fakeAccount{}, false
		if rec.AccountID != nil {
			account, known = f.accounts[*rec.AccountID]
		}
		if !known || account.recordsToPostgres {
			n++
		}
	}
	return n, nil
}

func (f *FakeStore) rootOrgOf(sessionID uuid.UUID) (uuid.UUID, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.sessions[sessionID]
	if !ok {
		return uuid.Nil, false
	}
	org, ok := f.projects[rec.ProjectID]
	return org, ok
}
