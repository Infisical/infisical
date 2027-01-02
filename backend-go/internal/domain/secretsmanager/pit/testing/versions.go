package pittest

import (
	"context"
	"sort"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/pit/models"
)

// SeedSecret stores the current state of a secret.
func (f *FakeStore) SeedSecret(s models.Secret) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.hist.secrets == nil {
		f.hist.secrets = map[uuid.UUID]models.Secret{}
	}
	f.hist.secrets[s.ID] = s
}

// SeedVersionRow stores one row of secret_versions_v2 with its writer.
func (f *FakeStore) SeedVersionRow(v models.ListedVersion) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.hist.versionRows = append(f.hist.versionRows, v)
}

// Snapshot captures the version rows and returns a function that puts them back.
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	saved := append([]models.ListedVersion(nil), f.hist.versionRows...)
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.hist.versionRows = saved
	}
}

func (f *FakeStore) FindSecret(_ context.Context, id uuid.UUID) (*models.Secret, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	s, ok := f.hist.secrets[id]
	if !ok {
		return nil, nil
	}
	return &s, nil
}

func (f *FakeStore) ListSecretVersions(_ context.Context, secretID uuid.UUID, limit, offset int) ([]models.ListedVersion, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []models.ListedVersion
	for _, v := range f.hist.versionRows {
		if v.SecretID == secretID {
			out = append(out, v)
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].CreatedAt.After(out[j].CreatedAt) })
	if offset >= len(out) {
		return nil, nil
	}
	out = out[offset:]
	if limit > 0 && limit < len(out) {
		out = out[:limit]
	}
	return out, nil
}

func (f *FakeStore) FindVersion(_ context.Context, id uuid.UUID) (*models.VersionRecord, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, v := range f.hist.versionRows {
		if v.ID == id {
			rec := v.VersionRecord
			rec.ProjectID = nil
			if s, ok := f.hist.secrets[v.SecretID]; ok {
				rec.ProjectID = s.ProjectID
			}
			return &rec, nil
		}
	}
	return nil, nil
}

func (f *FakeStore) LatestVersion(_ context.Context, folderID, secretID uuid.UUID) (*int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var latest *models.ListedVersion
	for i, v := range f.hist.versionRows {
		if v.SecretID == secretID && (latest == nil || v.Version > latest.Version) {
			latest = &f.hist.versionRows[i]
		}
	}
	if latest == nil || latest.FolderID != folderID {
		return nil, nil
	}
	version := latest.Version
	return &version, nil
}

func (f *FakeStore) RedactVersion(_ context.Context, id uuid.UUID, r models.Redaction) (*models.VersionRecord, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for i := range f.hist.versionRows {
		v := &f.hist.versionRows[i]
		if v.ID == id {
			redact(&v.VersionRecord, r)
			v.SecretValueBlindIndex, v.SecretValueOrgBlindIndex = nil, nil
			rec := v.VersionRecord
			return &rec, nil
		}
	}
	return nil, nil
}

func redact(v *models.VersionRecord, r models.Redaction) {
	at, by := r.At, r.ByUserID
	v.EncryptedValue, v.IsRedacted, v.RedactedAt, v.RedactedByUserID = r.EncryptedValue, true, &at, &by
}

func (f *FakeStore) ChildVersions(_ context.Context, parentIDs []uuid.UUID) ([]models.ChildVersion, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	parents := map[uuid.UUID]bool{}
	for _, id := range parentIDs {
		parents[id] = true
	}
	var out []models.ChildVersion
	for _, v := range f.hist.versionRows {
		if v.ParentVersionID != nil && parents[*v.ParentVersionID] {
			out = append(out, models.ChildVersion{ID: v.ID, IsRedacted: v.IsRedacted})
		}
	}
	return out, nil
}

func (f *FakeStore) RedactVersions(_ context.Context, ids []uuid.UUID, r models.Redaction) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	targets := map[uuid.UUID]bool{}
	for _, id := range ids {
		targets[id] = true
	}
	for i := range f.hist.versionRows {
		if targets[f.hist.versionRows[i].ID] {
			redact(&f.hist.versionRows[i].VersionRecord, r)
		}
	}
	return nil
}

// VersionSeed is a secret tagged "prod" in FolderID with versions 1 to 3 (Versions[0] is version 1),
// where version 2 carries the tag and Replica is a copy of version 1 made by replication.
type VersionSeed struct {
	ProjectID string
	FolderID  uuid.UUID
	SecretID  uuid.UUID
	Versions  []uuid.UUID
	Replica   uuid.UUID
	// UserID is a user who may be recorded as the redactor.
	UserID uuid.UUID
}
