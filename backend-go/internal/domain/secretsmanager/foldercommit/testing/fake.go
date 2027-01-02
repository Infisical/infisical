// Package foldercommittest holds the in-memory commit store and the store contract.
package foldercommittest

import (
	"context"
	"encoding/json"
	"sort"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/foldercommit/models"
	"github.com/infisical/api/internal/domain/secretsmanager/foldercommit/store"
)

type folderVersion struct {
	id, folderID uuid.UUID
	name         string
	version      int
}

type secretVersion struct {
	store.SecretVersion
	folderID uuid.UUID
	shared   bool
}

type checkpoint struct {
	id, commitID uuid.UUID
	seq          int
	resources    []store.CurrentResource
	entries      []store.TreeEntry
}

// FakeStore is an in-memory store.Store. Seed it with AddFolder, AddFolderVersion and AddSecretVersion.
type FakeStore struct {
	mu              sync.Mutex
	folders         map[uuid.UUID]store.Folder
	folderOrder     []uuid.UUID
	folderVersions  []folderVersion
	secretVersions  []secretVersion
	deletedSecrets  map[uuid.UUID]bool
	commits         []models.Commit
	changes         map[uuid.UUID][]models.Change
	checkpoints     []checkpoint
	treeCheckpoints []checkpoint
	seq             int
}

func NewFakeStore() *FakeStore {
	return &FakeStore{folders: map[uuid.UUID]store.Folder{}, deletedSecrets: map[uuid.UUID]bool{}, changes: map[uuid.UUID][]models.Change{}}
}

// Snapshot captures the state so pgtx.NewInMemoryRunner can roll it back.
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	commits := append([]models.Commit(nil), f.commits...)
	changes := make(map[uuid.UUID][]models.Change, len(f.changes))
	for k, v := range f.changes {
		changes[k] = v
	}
	checkpoints := append([]checkpoint(nil), f.checkpoints...)
	trees := append([]checkpoint(nil), f.treeCheckpoints...)
	seq := f.seq
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.commits, f.changes, f.checkpoints, f.treeCheckpoints, f.seq = commits, changes, checkpoints, trees, seq
	}
}

func (f *FakeStore) AddFolder(folder store.Folder) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.folders[folder.ID] = folder
	f.folderOrder = append(f.folderOrder, folder.ID)
}

func (f *FakeStore) AddFolderVersion(folderID uuid.UUID, name string, version int) uuid.UUID {
	f.mu.Lock()
	defer f.mu.Unlock()
	id := uuid.New()
	f.folderVersions = append(f.folderVersions, folderVersion{id: id, folderID: folderID, name: name, version: version})
	return id
}

// AddSecretVersion stores a shared version (personal when shared is false) of the secret in the folder.
func (f *FakeStore) AddSecretVersion(folderID uuid.UUID, v store.SecretVersion, shared bool) uuid.UUID {
	f.mu.Lock()
	defer f.mu.Unlock()
	if v.ID == uuid.Nil {
		v.ID = uuid.New()
	}
	f.secretVersions = append(f.secretVersions, secretVersion{SecretVersion: v, folderID: folderID, shared: shared})
	return v.ID
}

// DeleteSecret marks the secret row gone; its versions stay.
func (f *FakeStore) DeleteSecret(secretID uuid.UUID) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.deletedSecrets[secretID] = true
}

// Commits returns every commit in creation order.
func (f *FakeStore) Commits() []models.Commit {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]models.Commit(nil), f.commits...)
}

func (f *FakeStore) Changes(commitID uuid.UUID) []models.Change {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]models.Change(nil), f.changes[commitID]...)
}

// CheckpointCount and TreeCheckpointCount count what was written.
func (f *FakeStore) CheckpointCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.checkpoints)
}

func (f *FakeStore) TreeCheckpointCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.treeCheckpoints)
}

func (f *FakeStore) FindFolder(_ context.Context, id uuid.UUID) (*store.Folder, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	folder, ok := f.folders[id]
	if !ok {
		return nil, nil
	}
	return &folder, nil
}

func (f *FakeStore) EnvFolders(_ context.Context, envID uuid.UUID) ([]store.Folder, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []store.Folder
	for _, id := range f.folderOrder {
		if folder := f.folders[id]; folder.EnvID == envID {
			out = append(out, folder)
		}
	}
	return out, nil
}

func (f *FakeStore) latestFolderVersion(folderID uuid.UUID) *folderVersion {
	var latest *folderVersion
	for i := range f.folderVersions {
		if v := &f.folderVersions[i]; v.folderID == folderID && (latest == nil || v.version >= latest.version) {
			latest = v
		}
	}
	return latest
}

func (f *FakeStore) LatestFolderVersionName(_ context.Context, folderID uuid.UUID) (*string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if v := f.latestFolderVersion(folderID); v != nil {
		name := v.name
		return &name, nil
	}
	return nil, nil
}

type actorMetadata struct {
	ID   string `json:"id,omitempty"`
	Name string `json:"name,omitempty"`
}

func (f *FakeStore) InsertCommit(_ context.Context, commit store.NewCommit) (*models.Commit, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	metadata, err := json.Marshal(actorMetadata{ID: commit.Actor.ID, Name: commit.Actor.Name})
	if err != nil {
		return nil, err
	}
	f.seq++
	now := time.Date(2025, 1, 1, 0, 0, f.seq, 0, time.UTC)
	c := models.Commit{ID: uuid.New(), CommitID: int64(f.seq), FolderID: commit.FolderID, EnvID: commit.EnvID, ActorType: commit.Actor.Type,
		ActorMetadata: metadata, Message: commit.Message, CreatedAt: now, UpdatedAt: now}
	f.commits = append(f.commits, c)
	return &c, nil
}

func (f *FakeStore) InsertChanges(_ context.Context, commitID uuid.UUID, changes []models.Change) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.changes[commitID] = append(f.changes[commitID], changes...)
	return nil
}

func (f *FakeStore) findCommit(match func(models.Commit) bool) *models.Commit {
	var found *models.Commit
	for i := range f.commits {
		if c := f.commits[i]; match(c) && (found == nil || c.CommitID > found.CommitID) {
			found = &c
		}
	}
	return found
}

func (f *FakeStore) FindCommit(_ context.Context, id uuid.UUID) (*models.Commit, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.findCommit(func(c models.Commit) bool { return c.ID == id }), nil
}

func (f *FakeStore) inProject(c models.Commit, projectID string) bool {
	for _, folder := range f.folders {
		if folder.EnvID == c.EnvID {
			return folder.ProjectID == projectID
		}
	}
	return false
}

func (f *FakeStore) FindProjectCommit(_ context.Context, id uuid.UUID, projectID string) (*models.Commit, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.findCommit(func(c models.Commit) bool { return c.ID == id && f.inProject(c, projectID) }), nil
}

func (f *FakeStore) LatestProjectCommit(_ context.Context, folderID uuid.UUID, projectID string) (*models.Commit, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.findCommit(func(c models.Commit) bool { return c.FolderID == folderID && f.inProject(c, projectID) }), nil
}

func (f *FakeStore) LatestCommit(_ context.Context, folderID uuid.UUID) (*models.Commit, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.findCommit(func(c models.Commit) bool { return c.FolderID == folderID }), nil
}

func (f *FakeStore) LatestEnvCommit(_ context.Context, envID uuid.UUID) (*models.Commit, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.findCommit(func(c models.Commit) bool { return c.EnvID == envID }), nil
}

func (f *FakeStore) LatestCommitsOf(_ context.Context, folderIDs []uuid.UUID) ([]models.Commit, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []models.Commit
	for _, id := range folderIDs {
		if c := f.findCommit(func(c models.Commit) bool { return c.FolderID == id }); c != nil {
			out = append(out, *c)
		}
	}
	return out, nil
}

func (f *FakeStore) countAfter(match func(models.Commit) bool, after int64) int {
	n := 0
	for _, c := range f.commits {
		if match(c) && c.CommitID > after {
			n++
		}
	}
	return n
}

func (f *FakeStore) CountCommitsAfter(_ context.Context, folderID uuid.UUID, after int64) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.countAfter(func(c models.Commit) bool { return c.FolderID == folderID }, after), nil
}

func (f *FakeStore) CountEnvCommitsAfter(_ context.Context, envID uuid.UUID, after int64) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.countAfter(func(c models.Commit) bool { return c.EnvID == envID }, after), nil
}

// resource resolves a change or checkpoint row the way the Postgres joins do: personal secret versions and
// versions that no longer exist resolve to nothing.
func (f *FakeStore) resource(secretVersionID, folderVersionID *uuid.UUID, fromCheckpoint bool) (models.Resource, bool) {
	if secretVersionID != nil {
		for _, v := range f.secretVersions {
			if v.ID == *secretVersionID {
				if !v.shared {
					return models.Resource{}, false
				}
				return models.Resource{Kind: models.ResourceSecret, ID: v.SecretID, VersionID: v.ID, Name: v.Key, Version: v.Version, VersionIsText: fromCheckpoint}, true
			}
		}
		return models.Resource{}, false
	}
	if folderVersionID != nil {
		for _, v := range f.folderVersions {
			if v.id == *folderVersionID {
				return models.Resource{Kind: models.ResourceFolder, ID: v.folderID, VersionID: v.id, Name: v.name, Version: v.version, VersionIsText: fromCheckpoint}, true
			}
		}
	}
	return models.Resource{}, false
}

func (f *FakeStore) ReplayChanges(_ context.Context, folderID uuid.UUID, after, upTo int64) ([][]models.ResourceChange, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	commits := append([]models.Commit(nil), f.commits...)
	sort.Slice(commits, func(i, j int) bool { return commits[i].CommitID < commits[j].CommitID })
	var out [][]models.ResourceChange
	for _, c := range commits {
		if c.FolderID != folderID || c.CommitID <= after || c.CommitID > upTo {
			continue
		}
		var resolved []models.ResourceChange
		for _, ch := range f.changes[c.ID] {
			if res, ok := f.resource(ch.SecretVersionID, ch.FolderVersionID, false); ok {
				resolved = append(resolved, models.ResourceChange{Type: ch.Type, Resource: res})
			}
		}
		out = append(out, resolved)
	}
	return out, nil
}

func (f *FakeStore) CurrentResources(_ context.Context, folderID uuid.UUID) ([]store.CurrentResource, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []store.CurrentResource
	for _, id := range f.folderOrder {
		if child := f.folders[id]; child.ParentID != nil && *child.ParentID == folderID {
			if v := f.latestFolderVersion(child.ID); v != nil {
				versionID := v.id
				out = append(out, store.CurrentResource{FolderVersionID: &versionID})
			}
		}
	}
	latest := map[uuid.UUID]secretVersion{}
	var order []uuid.UUID
	for _, v := range f.secretVersions {
		if v.folderID != folderID || !v.shared || f.deletedSecrets[v.SecretID] {
			continue
		}
		cur, ok := latest[v.SecretID]
		if !ok {
			order = append(order, v.SecretID)
		}
		if !ok || v.Version > cur.Version {
			latest[v.SecretID] = v
		}
	}
	for _, id := range order {
		versionID := latest[id].ID
		out = append(out, store.CurrentResource{SecretVersionID: &versionID})
	}
	return out, nil
}

func (f *FakeStore) commitNumber(id uuid.UUID) (int64, models.Commit) {
	for _, c := range f.commits {
		if c.ID == id {
			return c.CommitID, c
		}
	}
	return 0, models.Commit{}
}

func (f *FakeStore) pick(list []checkpoint, match func(models.Commit) bool, better func(a, b checkpoint, an, bn int64) bool) *store.Checkpoint {
	var best *checkpoint
	var bestNumber int64
	for i := range list {
		number, commit := f.commitNumber(list[i].commitID)
		if !match(commit) {
			continue
		}
		if best == nil || better(list[i], *best, number, bestNumber) {
			best, bestNumber = &list[i], number
		}
	}
	if best == nil {
		return nil
	}
	return &store.Checkpoint{ID: best.id, FolderCommitID: best.commitID, CommitNumber: bestNumber}
}

func newer(a, b checkpoint, _, _ int64) bool          { return a.seq > b.seq }
func higherCommit(_, _ checkpoint, an, bn int64) bool { return an > bn }

func (f *FakeStore) LatestCheckpoint(_ context.Context, folderID uuid.UUID) (*store.Checkpoint, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.pick(f.checkpoints, func(c models.Commit) bool { return c.FolderID == folderID }, newer), nil
}

func (f *FakeStore) NearestCheckpoint(_ context.Context, folderID uuid.UUID, number int64) (*store.Checkpoint, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.pick(f.checkpoints, func(c models.Commit) bool { return c.FolderID == folderID && c.CommitID <= number }, higherCommit), nil
}

func (f *FakeStore) CheckpointResources(_ context.Context, checkpointID uuid.UUID) ([]models.Resource, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []models.Resource
	for _, cp := range f.checkpoints {
		if cp.id != checkpointID {
			continue
		}
		for _, r := range cp.resources {
			if res, ok := f.resource(r.SecretVersionID, r.FolderVersionID, true); ok {
				out = append(out, res)
			}
		}
	}
	return out, nil
}

func (f *FakeStore) InsertCheckpoint(_ context.Context, commitID uuid.UUID, resources []store.CurrentResource) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.seq++
	f.checkpoints = append(f.checkpoints, checkpoint{id: uuid.New(), commitID: commitID, seq: f.seq, resources: resources})
	return nil
}

func (f *FakeStore) LatestTreeCheckpoint(_ context.Context, envID uuid.UUID) (*store.Checkpoint, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.pick(f.treeCheckpoints, func(c models.Commit) bool { return c.EnvID == envID }, newer), nil
}

func (f *FakeStore) InsertTreeCheckpoint(_ context.Context, commitID uuid.UUID, entries []store.TreeEntry) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.seq++
	f.treeCheckpoints = append(f.treeCheckpoints, checkpoint{id: uuid.New(), commitID: commitID, seq: f.seq, entries: entries})
	return nil
}

func (f *FakeStore) SecretVersionAndPrevious(_ context.Context, versionID uuid.UUID) (*store.SecretVersion, *store.SecretVersion, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var current *store.SecretVersion
	for _, v := range f.secretVersions {
		if v.ID == versionID {
			c := v.SecretVersion
			current = &c
		}
	}
	if current == nil {
		return nil, nil, nil
	}
	for _, v := range f.secretVersions {
		if v.SecretID == current.SecretID && v.Version == current.Version-1 {
			p := v.SecretVersion
			return current, &p, nil
		}
	}
	return current, nil, nil
}

var _ store.Store = (*FakeStore)(nil)

// FakeFixtures seeds the fake the way the contract expects.
func FakeFixtures(f *FakeStore) Fixtures {
	return Fixtures{
		NewEnv: func(*testing.T) Env {
			env := Env{ProjectID: uuid.NewString(), EnvID: uuid.New(), RootID: uuid.New()}
			f.AddFolder(store.Folder{ID: env.RootID, EnvID: env.EnvID, Name: "root", ProjectID: env.ProjectID})
			return env
		},
		AddFolder: func(_ *testing.T, env Env, parentID uuid.UUID, name string) (uuid.UUID, uuid.UUID) {
			id := uuid.New()
			f.AddFolder(store.Folder{ID: id, EnvID: env.EnvID, ParentID: &parentID, Name: name, ProjectID: env.ProjectID})
			return id, f.AddFolderVersion(id, name, 1)
		},
		AddSecretVersion: func(_ *testing.T, folderID, secretID uuid.UUID, key string, n int, shared bool) (uuid.UUID, uuid.UUID) {
			if secretID == uuid.Nil {
				secretID = uuid.New()
			}
			return secretID, f.AddSecretVersion(folderID, store.SecretVersion{SecretID: secretID, Version: n, Key: key}, shared)
		},
	}
}
