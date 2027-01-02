package service

import (
	"context"
	"encoding/base64"
	"encoding/json"

	"github.com/google/uuid"

	commitmodels "github.com/infisical/api/internal/domain/secretsmanager/foldercommit/models"
	"github.com/infisical/api/internal/domain/secretsmanager/pit/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// HiddenSecretValue replaces a value the actor may not read.
const HiddenSecretValue = "<hidden-by-infisical>"

type MetadataEntry struct {
	IsEncrypted bool
	Key         string
	Value       string
}

// SecretVersionView is a secret version decrypted for the actor, its value masked when the actor may not read it.
type SecretVersionView struct {
	models.SecretVersion
	Comment  string
	Value    string
	Metadata []MetadataEntry
}

// ChangeDetail is one commit change with the versions it moved between.
type ChangeDetail struct {
	models.CommitChange
	SecretVersions []SecretVersionView
	FolderVersions []models.FolderVersion
}

type CommitDetail struct {
	Commit   models.Commit
	IsLatest bool
	Changes  []ChangeDetail
}

// commitInProject finds the commit and checks commit read access at its folder. A missing commit is a 500, as the
// TS DAL wraps its not-found error in a database error.
func (s *Service) commitInProject(ctx context.Context, actor *auth.Identity, projectID, commitID string) (*models.Commit, *Location, Access, error) {
	id, err := uuid.Parse(commitID)
	if err != nil {
		return nil, nil, nil, errutil.DatabaseErr("Failed to execute db ops").WithErrf("pit.commitInProject(id=%s): %w", commitID, err)
	}
	commit, err := s.deps.Commits.FindCommit(ctx, id, projectID)
	if err != nil {
		return nil, nil, nil, err
	}
	if commit == nil {
		return nil, nil, nil, errutil.DatabaseErr("Failed to execute db ops").WithErrf("pit.commitInProject: folder commit not found for ID %s", commitID)
	}
	loc, err := s.deps.Folders.Locate(ctx, projectID, commit.FolderID)
	if err != nil {
		return nil, nil, nil, err
	}
	if loc == nil {
		return nil, nil, nil, errutil.NotFound("Folder for commit %s not found", commitID)
	}
	access, err := s.deps.Permission.ProjectAccess(ctx, actor, projectID)
	if err != nil {
		return nil, nil, nil, err
	}
	if err := assertReadCommits(access, loc.EnvSlug, loc.Path); err != nil {
		return nil, nil, nil, err
	}
	return commit, loc, access, nil
}

func (s *Service) CommitChanges(ctx context.Context, actor *auth.Identity, projectID, commitID string) (*CommitDetail, error) {
	commit, loc, access, err := s.commitInProject(ctx, actor, projectID, commitID)
	if err != nil {
		return nil, err
	}
	changes, err := s.deps.Commits.CommitChanges(ctx, commit.ID, projectID)
	if err != nil {
		return nil, err
	}
	latest, err := s.deps.Commits.LatestCommitID(ctx, commit.FolderID, projectID)
	if err != nil {
		return nil, err
	}
	detail := &CommitDetail{Commit: *commit, IsLatest: latest != nil && *latest == commit.ID, Changes: make([]ChangeDetail, 0, len(changes))}
	var decrypter Decrypter
	for _, ch := range changes {
		d := ChangeDetail{CommitChange: ch}
		switch {
		case ch.Secret != nil:
			if decrypter == nil {
				if !access.CanReadCommits(loc.EnvSlug, loc.Path) {
					return nil, errutil.Forbidden("You do not have permission to read secret versions")
				}
				if decrypter, err = s.deps.Ciphers.ProjectDecrypter(ctx, projectID); err != nil {
					return nil, err
				}
			}
			d.SecretVersions, err = s.secretVersions(ctx, actor, access, decrypter, *loc, ch.Secret.SecretID, models.ComparedVersions(ch.Secret.Version, ch.IsUpdate))
		case ch.Folder != nil:
			d.FolderVersions, err = s.deps.Commits.FolderVersions(ctx, ch.Folder.FolderID, models.ComparedVersions(ch.Folder.Version, ch.IsUpdate))
		default:
			err = errutil.InternalServer("Something went wrong").WithErrf("pit.CommitChanges: change %s has no resource version", ch.ID)
		}
		if err != nil {
			return nil, err
		}
		detail.Changes = append(detail.Changes, d)
	}
	return detail, nil
}

// secretVersions decrypts the versions the actor may see. A version keeps the key and tags it was written with,
// so the secret as it is now must allow reading the value too.
func (s *Service) secretVersions(ctx context.Context, actor *auth.Identity, access Access, decrypter Decrypter, loc Location,
	secretID uuid.UUID, numbers []int) ([]SecretVersionView, error) {
	versions, err := s.deps.Commits.SecretVersions(ctx, secretID, numbers)
	if err != nil {
		return nil, err
	}
	currentKey, err := s.deps.Commits.SecretKey(ctx, secretID)
	if err != nil {
		return nil, err
	}
	out := []SecretVersionView{}
	for _, v := range versions {
		if !v.VisibleTo(actor.ActorID) {
			continue
		}
		view, err := decryptVersion(decrypter, v)
		if err != nil {
			return nil, err
		}
		hidden := !access.CanReadSecretValue(loc.EnvSlug, loc.Path, v.Key, v.TagSlugs)
		if currentKey != nil && !access.CanReadSecretValue(loc.EnvSlug, loc.Path, *currentKey, nil) {
			hidden = true
		}
		if hidden {
			view.Value = HiddenSecretValue
		}
		out = append(out, view)
	}
	return out, nil
}

func decryptVersion(decrypter Decrypter, v models.SecretVersion) (SecretVersionView, error) {
	view := SecretVersionView{SecretVersion: v, Metadata: []MetadataEntry{}}
	decrypt := func(blob []byte) (string, error) {
		if len(blob) == 0 {
			return "", nil
		}
		plain, err := decrypter.Decrypt(blob)
		if err != nil {
			return "", errutil.InternalServer("Failed to decrypt secret version").WithErrf("pit.decryptVersion(id=%s): %w", v.ID, err)
		}
		return string(plain), nil
	}
	var err error
	if view.Value, err = decrypt(v.EncryptedValue); err != nil {
		return view, err
	}
	if view.Comment, err = decrypt(v.EncryptedComment); err != nil {
		return view, err
	}
	var stored []struct {
		Key            string `json:"key"`
		Value          string `json:"value"`
		EncryptedValue string `json:"encryptedValue"`
	}
	if len(v.Metadata) > 0 && json.Unmarshal(v.Metadata, &stored) != nil {
		stored = nil
	}
	for _, m := range stored {
		entry := MetadataEntry{Key: m.Key, Value: m.Value, IsEncrypted: m.EncryptedValue != ""}
		if entry.IsEncrypted {
			blob, err := base64.StdEncoding.DecodeString(m.EncryptedValue)
			if err != nil {
				return view, errutil.InternalServer("Failed to decrypt secret metadata").WithErrf("pit.decryptVersion(id=%s): %w", v.ID, err)
			}
			if entry.Value, err = decrypt(blob); err != nil {
				return view, err
			}
		}
		view.Metadata = append(view.Metadata, entry)
	}
	return view, nil
}

// StateAt lists the folder's resources as they were at the commit.
func (s *Service) StateAt(ctx context.Context, actor *auth.Identity, projectID, commitID string) ([]commitmodels.Resource, error) {
	commit, _, _, err := s.commitInProject(ctx, actor, projectID, commitID)
	if err != nil {
		return nil, err
	}
	return s.deps.States.StateAtCommit(ctx, commit.ID, projectID)
}
