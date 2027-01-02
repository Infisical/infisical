package pittest

import (
	"context"
	"sort"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/pit/models"
)

// HistorySeed names what Fixtures.History created: one commit of a project's folder that updates secret
// SecretKey to version 2 (tagged "prod") and folder FolderName to version 2.
type HistorySeed struct {
	ProjectID     string
	FolderID      uuid.UUID
	CommitID      uuid.UUID
	SecretID      uuid.UUID
	SecretKey     string
	ChangedFolder uuid.UUID
	FolderName    string
}

type historyCommit struct {
	commit    models.Commit
	projectID string
	changes   []models.CommitChange
}

type fakeHistory struct {
	commits        []historyCommit
	folderVersions map[uuid.UUID][]models.FolderVersion
	secretVersions []models.SecretVersion
	secretKeys     map[uuid.UUID]string
	secrets        map[uuid.UUID]models.Secret
	versionRows    []models.ListedVersion
}

// SeedCommit records a commit of the project with its changes, numbered after every commit seeded so far.
func (f *FakeStore) SeedCommit(projectID string, commit models.Commit, changes []models.CommitChange) models.Commit {
	f.mu.Lock()
	defer f.mu.Unlock()
	commit.CommitID = int64(len(f.hist.commits) + 1)
	for i := range changes {
		changes[i].FolderCommitID = commit.ID
	}
	f.hist.commits = append(f.hist.commits, historyCommit{commit: commit, projectID: projectID, changes: changes})
	return commit
}

func (f *FakeStore) SeedFolderVersion(folderID uuid.UUID, v models.FolderVersion) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.hist.folderVersions == nil {
		f.hist.folderVersions = map[uuid.UUID][]models.FolderVersion{}
	}
	f.hist.folderVersions[folderID] = append(f.hist.folderVersions[folderID], v)
}

func (f *FakeStore) SeedSecretVersion(v models.SecretVersion) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.hist.secretVersions = append(f.hist.secretVersions, v)
}

func (f *FakeStore) SetSecretKey(secretID uuid.UUID, key string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.hist.secretKeys == nil {
		f.hist.secretKeys = map[uuid.UUID]string{}
	}
	f.hist.secretKeys[secretID] = key
}

// SeedHistory builds the HistorySeed layout in the fake.
func (f *FakeStore) SeedHistory() HistorySeed {
	seed := HistorySeed{ProjectID: uuid.NewString(), FolderID: uuid.New(), SecretID: uuid.New(), SecretKey: "DB_URL",
		ChangedFolder: uuid.New(), FolderName: "nested"}
	at := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	f.SetSecretKey(seed.SecretID, seed.SecretKey)
	var secretVersionID uuid.UUID
	for v := 1; v <= 2; v++ {
		sv := models.SecretVersion{ID: uuid.New(), SecretID: seed.SecretID, Version: v, Key: seed.SecretKey, CreatedAt: at.Add(time.Duration(v) * time.Minute), TagSlugs: []string{}}
		if v == 2 {
			sv.TagSlugs = []string{"prod"}
			secretVersionID = sv.ID
		}
		f.SeedSecretVersion(sv)
		version := v
		f.SeedFolderVersion(seed.ChangedFolder, models.FolderVersion{Version: &version, Name: seed.FolderName})
	}
	folderVersionID := uuid.New()
	c := f.SeedCommit(seed.ProjectID, models.Commit{ID: uuid.New(), FolderID: seed.FolderID, ActorType: "user", ActorMetadata: []byte(`{}`), CreatedAt: at, UpdatedAt: at},
		[]models.CommitChange{
			{ID: uuid.New(), ChangeType: models.ChangeAdd, IsUpdate: true, SecretVersionID: &secretVersionID,
				Secret: &models.SecretChange{SecretID: seed.SecretID, Key: seed.SecretKey, Version: 2}},
			{ID: uuid.New(), ChangeType: models.ChangeAdd, IsUpdate: true, FolderVersionID: &folderVersionID,
				Folder: &models.FolderChange{FolderID: seed.ChangedFolder, Name: seed.FolderName, Version: 2}},
		})
	seed.CommitID = c.ID
	return seed
}

func (f *FakeStore) FindCommit(_ context.Context, id uuid.UUID, projectID string) (*models.Commit, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, c := range f.hist.commits {
		if c.commit.ID == id && c.projectID == projectID {
			commit := c.commit
			return &commit, nil
		}
	}
	return nil, nil
}

func (f *FakeStore) LatestCommitID(_ context.Context, folderID uuid.UUID, projectID string) (*uuid.UUID, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var latest *models.Commit
	for i, c := range f.hist.commits {
		if c.commit.FolderID == folderID && c.projectID == projectID && (latest == nil || c.commit.CommitID > latest.CommitID) {
			latest = &f.hist.commits[i].commit
		}
	}
	if latest == nil {
		return nil, nil
	}
	id := latest.ID
	return &id, nil
}

func (f *FakeStore) CommitChanges(_ context.Context, commitID uuid.UUID, projectID string) ([]models.CommitChange, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []models.CommitChange{}
	for _, c := range f.hist.commits {
		if c.commit.ID != commitID || c.projectID != projectID {
			continue
		}
		for _, ch := range c.changes {
			ch.CommitCreatedAt, ch.ActorType, ch.ActorMetadata, ch.Message, ch.FolderID =
				c.commit.CreatedAt, c.commit.ActorType, c.commit.ActorMetadata, c.commit.Message, c.commit.FolderID
			out = append(out, ch)
		}
	}
	return out, nil
}

func (f *FakeStore) FolderVersions(_ context.Context, folderID uuid.UUID, versions []int) ([]models.FolderVersion, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []models.FolderVersion{}
	for _, v := range f.hist.folderVersions[folderID] {
		if v.Version != nil && contains(versions, *v.Version) {
			out = append(out, v)
		}
	}
	return out, nil
}

func (f *FakeStore) SecretVersions(_ context.Context, secretID uuid.UUID, versions []int) ([]models.SecretVersion, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []models.SecretVersion{}
	for _, v := range f.hist.secretVersions {
		if v.SecretID == secretID && contains(versions, v.Version) {
			out = append(out, v)
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].CreatedAt.After(out[j].CreatedAt) })
	return out, nil
}

func (f *FakeStore) SecretKey(_ context.Context, secretID uuid.UUID) (*string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	key, ok := f.hist.secretKeys[secretID]
	if !ok {
		return nil, nil
	}
	return &key, nil
}

func contains(list []int, v int) bool {
	for _, x := range list {
		if x == v {
			return true
		}
	}
	return false
}
