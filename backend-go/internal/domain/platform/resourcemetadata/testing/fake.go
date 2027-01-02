// Package resourcemetadatatest provides the in-memory Store and the contract every Store must pass.
package resourcemetadatatest

import (
	"bytes"
	"context"
	"slices"
	"sort"
	"sync"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/resourcemetadata/models"
	"github.com/infisical/api/internal/domain/platform/resourcemetadata/store"
)

// Secret is what the fake knows about a secret that metadata searches look at.
type Secret struct {
	ID          uuid.UUID
	Key         string
	OrgID       uuid.UUID
	ProjectID   string
	Environment string
	FolderID    uuid.UUID
	// Reserved marks a secret in a reserved folder, which unscoped searches skip.
	Reserved bool
	// Personal marks a personal override, which searches never return.
	Personal bool
	Tags     []store.SecretTag
}

type ownerKey struct {
	kind models.OwnerKind
	id   uuid.UUID
}

// FakeStore is an in-memory store.Store.
type FakeStore struct {
	mu      sync.Mutex
	entries map[ownerKey][]models.Entry
	secrets map[uuid.UUID]Secret
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore {
	return &FakeStore{entries: map[ownerKey][]models.Entry{}, secrets: map[uuid.UUID]Secret{}}
}

// AddSecret makes a secret visible to searches.
func (f *FakeStore) AddSecret(secret Secret) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.secrets[secret.ID] = secret
}

// Snapshot captures the state for pgtx.NewInMemoryRunner.
func (f *FakeStore) Snapshot() (restore func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	saved := make(map[ownerKey][]models.Entry, len(f.entries))
	for owner, entries := range f.entries {
		saved[owner] = slices.Clone(entries)
	}
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.entries = saved
	}
}

func (f *FakeStore) ListByOwner(_ context.Context, owner models.Owner) ([]models.Entry, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.entries[ownerKey{owner.Kind, owner.ID}]), nil
}

func (f *FakeStore) Add(_ context.Context, _ uuid.UUID, owner models.Owner, entries []models.Entry) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	key := ownerKey{owner.Kind, owner.ID}
	for _, entry := range entries {
		entry.EncryptedValue = bytes.Clone(entry.EncryptedValue)
		if entry.EncryptedValue != nil {
			entry.Value = ""
		}
		f.entries[key] = append(f.entries[key], entry)
	}
	return nil
}

func (f *FakeStore) DeleteByOwner(_ context.Context, owner models.Owner) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.entries, ownerKey{owner.Kind, owner.ID})
	return nil
}

func inScope(secret Secret, scope store.SecretScope) bool {
	if secret.Personal || secret.OrgID != scope.OrgID || secret.ProjectID != scope.ProjectID {
		return false
	}
	if scope.FolderIDs != nil {
		if !slices.Contains(scope.FolderIDs, secret.FolderID) {
			return false
		}
	} else if secret.Reserved {
		return false
	}
	if scope.Environments != nil && !slices.Contains(scope.Environments, secret.Environment) {
		return false
	}
	if len(scope.TagSlugs) == 0 {
		return true
	}
	return slices.ContainsFunc(secret.Tags, func(tag store.SecretTag) bool { return slices.Contains(scope.TagSlugs, tag.Slug) })
}

// search returns the in-scope secrets accepted by candidate, each with the entries passing keep.
func (f *FakeStore) search(scope store.SecretScope, candidate func([]models.Entry) bool, keep func(models.Entry) bool) []store.SecretMatch {
	f.mu.Lock()
	defer f.mu.Unlock()
	var matches []store.SecretMatch
	for id, secret := range f.secrets {
		entries := f.entries[ownerKey{models.OwnerSecret, id}]
		if !inScope(secret, scope) || !candidate(entries) {
			continue
		}
		match := store.SecretMatch{SecretID: id, SecretKey: secret.Key, FolderID: secret.FolderID, Tags: slices.Clone(secret.Tags)}
		sort.Slice(match.Tags, func(i, j int) bool { return match.Tags[i].Slug < match.Tags[j].Slug })
		for _, entry := range entries {
			if keep(entry) {
				match.Metadata = append(match.Metadata, entry)
			}
		}
		matches = append(matches, match)
	}
	// Postgres orders uuids by their bytes.
	sort.Slice(matches, func(i, j int) bool { return bytes.Compare(matches[i].SecretID[:], matches[j].SecretID[:]) < 0 })
	if len(matches) > store.MaxSearchSecrets {
		matches = matches[:store.MaxSearchSecrets]
	}
	return matches
}

func plaintextPairs(entries []models.Entry) []models.Pair {
	var pairs []models.Pair
	for _, entry := range entries {
		if entry.EncryptedValue == nil {
			pairs = append(pairs, models.Pair{Key: entry.Key, Value: entry.Value})
		}
	}
	return pairs
}

func (f *FakeStore) SearchSecrets(_ context.Context, scope store.SecretScope, combine models.Combine, filters []models.Pair) ([]store.SecretMatch, error) {
	return f.search(scope,
		func(entries []models.Entry) bool {
			_, ok := models.Match(combine, filters, plaintextPairs(entries))
			return ok
		},
		func(entry models.Entry) bool {
			return entry.EncryptedValue == nil && slices.Contains(filters, models.Pair{Key: entry.Key, Value: entry.Value})
		}), nil
}

func (f *FakeStore) SearchSecretsWithEncryptedValues(_ context.Context, scope store.SecretScope, filters []models.Pair) ([]store.SecretMatch, error) {
	underFilterKey := func(entry models.Entry) bool {
		return slices.ContainsFunc(filters, func(filter models.Pair) bool { return filter.Key == entry.Key })
	}
	return f.search(scope,
		func(entries []models.Entry) bool {
			return slices.ContainsFunc(entries, func(entry models.Entry) bool {
				return entry.EncryptedValue != nil && underFilterKey(entry)
			})
		},
		underFilterKey), nil
}

func storeTag(slug string) store.SecretTag { return store.SecretTag{ID: uuid.New(), Slug: slug} }
