// Package pittest holds the in-memory commit history store and its contract.
package pittest

import (
	"context"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/pit/models"
	"github.com/infisical/api/internal/domain/secretsmanager/pit/store"
)

// ChangeSpec describes one change a seeded commit carries. Personal marks a change to a personal secret override.
type ChangeSpec struct {
	Secret     bool
	Name       string
	ChangeType models.ChangeType
	IsUpdate   bool
	Personal   bool
}

// CommitSpec describes a commit to seed.
type CommitSpec struct {
	ActorType string
	ActorID   string
	ActorName string
	Message   string
	CreatedAt time.Time
	Changes   []ChangeSpec
}

type fakeCommit struct {
	commit  models.Commit
	spec    CommitSpec
	changes []ChangeSpec
}

// FakeStore is an in-memory Store.
type FakeStore struct {
	mu      sync.Mutex
	commits []fakeCommit
	hist    fakeHistory
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore { return &FakeStore{} }

// Seed records a commit on folderID and returns its id.
func (f *FakeStore) Seed(folderID uuid.UUID, spec CommitSpec) uuid.UUID {
	f.mu.Lock()
	defer f.mu.Unlock()
	var msg *string
	if spec.Message != "" {
		msg = &spec.Message
	}
	c := models.Commit{
		ID: uuid.New(), CommitID: int64(len(f.commits) + 1), FolderID: folderID, ActorType: spec.ActorType,
		Message: msg, CreatedAt: spec.CreatedAt, UpdatedAt: spec.CreatedAt,
	}
	f.commits = append(f.commits, fakeCommit{commit: c, spec: spec, changes: spec.Changes})
	return c.ID
}

func personalOnly(fc fakeCommit) bool {
	if len(fc.changes) == 0 {
		return false
	}
	for _, ch := range fc.changes {
		if !ch.Personal {
			return false
		}
	}
	return true
}

func (f *FakeStore) history(folderID uuid.UUID) []fakeCommit {
	var out []fakeCommit
	for _, fc := range f.commits {
		if fc.commit.FolderID == folderID && !personalOnly(fc) {
			out = append(out, fc)
		}
	}
	return out
}

func (f *FakeStore) CountByFolder(_ context.Context, folderID uuid.UUID) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.history(folderID)), nil
}

func authorLabel(spec CommitSpec) string {
	if spec.ActorName != "" {
		return spec.ActorName
	}
	return spec.ActorType
}

func matches(fc fakeCommit, term string) bool {
	term = strings.ToLower(term)
	if fc.commit.Message != nil && strings.Contains(strings.ToLower(*fc.commit.Message), term) {
		return true
	}
	if strings.HasPrefix(fc.commit.ID.String(), term) || strings.Contains(strings.ToLower(authorLabel(fc.spec)), term) {
		return true
	}
	for _, ch := range fc.changes {
		if !ch.Personal && strings.Contains(strings.ToLower(ch.Name), term) {
			return true
		}
	}
	return false
}

func counts(changes []ChangeSpec) []models.ChangeCount {
	var out []models.ChangeCount
	for _, ch := range changes {
		if ch.Personal {
			continue
		}
		i := -1
		for j, c := range out {
			if c.ChangeType == ch.ChangeType && c.IsUpdate == ch.IsUpdate {
				i = j
			}
		}
		if i < 0 {
			out = append(out, models.ChangeCount{ChangeType: ch.ChangeType, IsUpdate: ch.IsUpdate})
			i = len(out) - 1
		}
		out[i].TotalCount++
		if ch.Secret {
			out[i].SecretCount++
		} else {
			out[i].FolderCount++
		}
	}
	return out
}

func (f *FakeStore) ListByFolder(_ context.Context, folderID uuid.UUID, opts models.ListOptions) (*models.Page, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var hits []fakeCommit
	for _, fc := range f.history(folderID) {
		if opts.ActorType != "" && fc.spec.ActorType != opts.ActorType {
			continue
		}
		if opts.ActorID != "" && fc.spec.ActorID != opts.ActorID {
			continue
		}
		if opts.Search != "" && !matches(fc, opts.Search) {
			continue
		}
		hits = append(hits, fc)
	}
	sort.SliceStable(hits, func(i, j int) bool {
		if opts.Sort == models.SortAsc {
			return hits[i].commit.CreatedAt.Before(hits[j].commit.CreatedAt)
		}
		return hits[i].commit.CreatedAt.After(hits[j].commit.CreatedAt)
	})
	page := &models.Page{Commits: []models.Commit{}, Total: len(hits), HasMore: opts.Offset+opts.Limit < len(hits)}
	for i := opts.Offset; i < len(hits) && i < opts.Offset+opts.Limit; i++ {
		c := hits[i].commit
		c.ChangeCounts = counts(hits[i].changes)
		page.Commits = append(page.Commits, c)
	}
	return page, nil
}

func (f *FakeStore) ListAuthors(_ context.Context, folderID uuid.UUID) ([]models.Author, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	latest := map[[2]string]fakeCommit{}
	for _, fc := range f.history(folderID) {
		key := [2]string{fc.spec.ActorType, fc.spec.ActorID}
		if prev, ok := latest[key]; !ok || fc.commit.CreatedAt.After(prev.commit.CreatedAt) {
			latest[key] = fc
		}
	}
	keys := make([][2]string, 0, len(latest))
	for k := range latest {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool {
		if keys[i][0] != keys[j][0] {
			return keys[i][0] < keys[j][0]
		}
		return keys[i][1] < keys[j][1]
	})
	authors := make([]models.Author, 0, len(keys))
	for _, k := range keys {
		spec := latest[k].spec
		a := models.Author{ActorType: spec.ActorType}
		if spec.ActorID != "" {
			a.ActorID = &spec.ActorID
		}
		if spec.ActorName != "" {
			a.Name = &spec.ActorName
		}
		authors = append(authors, a)
	}
	return authors, nil
}
