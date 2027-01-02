package service

import (
	"context"
	"encoding/json"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/foldercommit/models"
	"github.com/infisical/api/internal/domain/secretsmanager/foldercommit/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type CreateInput struct {
	// ActorType and ActorID name the author; ActorType is "platform" for system writes.
	ActorType string
	ActorID   string
	// Message is used when not blank; otherwise the changes are summarized.
	Message  string
	FolderID uuid.UUID
	Changes  []models.Change
	// KeepUnchanged records secret updates even when the new version equals the previous one, as a
	// rollback does.
	KeepUnchanged bool
}

// Create records a commit in the caller's transaction (a new one when tx is nil). It returns nil when every
// change was an update that changed nothing.
func (s *Service) Create(ctx context.Context, tx *pgtx.Tx, in CreateInput) (*models.Commit, error) {
	actor := models.Actor{Type: in.ActorType, ID: in.ActorID}
	if in.ActorID != "" && (in.ActorType == string(auth.ActorTypeUser) || in.ActorType == string(auth.ActorTypeIdentity)) {
		name, err := s.deps.Actors.Name(ctx, in.ActorType, in.ActorID)
		if err != nil {
			return nil, err
		}
		actor.Name = name
	}
	var created *models.Commit
	err := s.run(ctx, tx, func(ctx context.Context, st store.Store, tx *pgtx.Tx) error {
		var err error
		created, err = s.create(ctx, st, tx, actor, in)
		return err
	})
	return created, err
}

func (s *Service) create(ctx context.Context, st store.Store, tx *pgtx.Tx, actor models.Actor, in CreateInput) (*models.Commit, error) {
	folder, err := st.FindFolder(ctx, in.FolderID)
	if err != nil {
		return nil, err
	}
	if folder == nil {
		return nil, errutil.NotFound("Folder with ID %s not found", in.FolderID)
	}
	changes := in.Changes
	if !in.KeepUnchanged {
		if changes, err = s.dropUnchanged(ctx, st, folder.ProjectID, changes); err != nil {
			return nil, err
		}
		if len(changes) == 0 {
			return nil, nil
		}
	}
	commit, err := st.InsertCommit(ctx, store.NewCommit{
		Actor: actor, Message: models.Message(in.Message, changes), FolderID: folder.ID, EnvID: folder.EnvID,
	})
	if err != nil {
		return nil, err
	}
	if err := st.InsertChanges(ctx, commit.ID, changes); err != nil {
		return nil, err
	}
	for _, c := range changes {
		if c.Type == models.ChangeDelete && c.DeletedFolderID != nil {
			if err := s.recordNestedDeletes(ctx, st, actor, folder.EnvID, *c.DeletedFolderID, folder.Name, 1); err != nil {
				return nil, err
			}
		}
	}
	if err := s.checkpointFolder(ctx, st, folder.ID, commit); err != nil {
		return nil, err
	}
	if folder.ParentID == nil {
		latest, err := st.LatestTreeCheckpoint(ctx, folder.EnvID)
		if err != nil {
			return nil, err
		}
		if latest == nil {
			commitID := commit.ID
			if err := s.treeCheckpoint(ctx, st, TreeCheckpointJob{EnvID: folder.EnvID, FolderCommitID: &commitID}); err != nil {
				return nil, err
			}
		}
	}
	envID := folder.EnvID
	tx.AfterCommit(func(ctx context.Context) {
		if err := s.deps.Queue.ScheduleTreeCheckpoint(ctx, TreeCheckpointJob{EnvID: envID}, 0); err != nil {
			s.logger.ErrorContext(ctx, "failed to schedule folder tree checkpoint", "envId", envID, "error", err)
		}
	})
	return commit, nil
}

// dropUnchanged removes secret updates whose new version has the same content as the previous one.
func (s *Service) dropUnchanged(ctx context.Context, st store.Store, projectID string, changes []models.Change) ([]models.Change, error) {
	var decrypter Decrypter
	kept := make([]models.Change, 0, len(changes))
	for _, c := range changes {
		if !c.IsSecretUpdate() {
			kept = append(kept, c)
			continue
		}
		current, previous, err := st.SecretVersionAndPrevious(ctx, *c.SecretVersionID)
		if err != nil {
			return nil, err
		}
		if current == nil || previous == nil {
			kept = append(kept, c)
			continue
		}
		if decrypter == nil {
			if decrypter, err = s.deps.Ciphers.ProjectDecrypter(ctx, projectID); err != nil {
				return nil, err
			}
		}
		a, err := versionContent(decrypter, current)
		if err != nil {
			return nil, err
		}
		b, err := versionContent(decrypter, previous)
		if err != nil {
			return nil, err
		}
		if !a.SameAs(b) {
			kept = append(kept, c)
		}
	}
	return kept, nil
}

func versionContent(d Decrypter, v *store.SecretVersion) (models.SecretVersionContent, error) {
	decrypt := func(blob []byte) (string, error) {
		if len(blob) == 0 {
			return "", nil
		}
		plain, err := d.Decrypt(blob)
		if err != nil {
			return "", errutil.InternalServer("Failed to decrypt secret version").WithErrf("foldercommit.versionContent(version=%s): %w", v.ID, err)
		}
		return string(plain), nil
	}
	value, err := decrypt(v.EncryptedValue)
	if err != nil {
		return models.SecretVersionContent{}, err
	}
	comment, err := decrypt(v.EncryptedComment)
	if err != nil {
		return models.SecretVersionContent{}, err
	}
	var metadata []map[string]any
	if len(v.Metadata) > 0 {
		// Metadata that is not an array of objects compares as empty, like the TS backend.
		_ = json.Unmarshal(v.Metadata, &metadata)
	}
	return models.SecretVersionContent{Key: v.Key, Value: value, Comment: comment, SkipMultiline: v.SkipMultiline, Metadata: metadata, TagIDs: v.TagIDs}, nil
}

// recordNestedDeletes gives a deleted folder a commit removing everything it held, and recurses into the
// subfolders it held, so their histories end with the deletion.
func (s *Service) recordNestedDeletes(ctx context.Context, st store.Store, actor models.Actor, envID, folderID uuid.UUID, parentName string, depth int) error {
	if depth > models.MaxNestedDepth {
		return nil
	}
	name, err := st.LatestFolderVersionName(ctx, folderID)
	if err != nil || name == nil {
		return err
	}
	last, err := st.LatestCommit(ctx, folderID)
	if err != nil || last == nil {
		return err
	}
	state, err := s.reconstruct(ctx, st, last)
	if err != nil {
		return err
	}
	resources := state.Resources()
	changes := make([]models.Change, 0, len(resources))
	for _, r := range resources {
		versionID := r.VersionID
		if r.Kind == models.ResourceFolder {
			changes = append(changes, models.Change{Type: models.ChangeDelete, FolderVersionID: &versionID})
		} else {
			changes = append(changes, models.Change{Type: models.ChangeDelete, SecretVersionID: &versionID})
		}
	}
	message := "Parent folder " + parentName + " deleted"
	commit, err := st.InsertCommit(ctx, store.NewCommit{Actor: actor, Message: &message, FolderID: folderID, EnvID: envID})
	if err != nil {
		return err
	}
	if err := st.InsertChanges(ctx, commit.ID, changes); err != nil {
		return err
	}
	for _, r := range resources {
		if r.Kind == models.ResourceFolder {
			if err := s.recordNestedDeletes(ctx, st, actor, envID, r.ID, *name, depth+1); err != nil {
				return err
			}
		}
	}
	return nil
}

// reconstruct rebuilds the folder's state at commit from its nearest checkpoint.
func (s *Service) reconstruct(ctx context.Context, st store.Store, commit *models.Commit) (*models.State, error) {
	checkpoint, err := st.NearestCheckpoint(ctx, commit.FolderID, commit.CommitID)
	if err != nil {
		return nil, err
	}
	if checkpoint == nil {
		return nil, errutil.NotFound("Nearest checkpoint not found for commit %s", commit.ID)
	}
	resources, err := st.CheckpointResources(ctx, checkpoint.ID)
	if err != nil {
		return nil, err
	}
	state := models.NewState(resources)
	replay, err := st.ReplayChanges(ctx, commit.FolderID, checkpoint.CommitNumber, commit.CommitID)
	if err != nil {
		return nil, err
	}
	for _, changes := range replay {
		state.Apply(changes)
	}
	return state, nil
}

// checkpointFolder snapshots the folder's current resources once CheckpointWindow commits have passed
// since its last checkpoint, or when it has none.
func (s *Service) checkpointFolder(ctx context.Context, st store.Store, folderID uuid.UUID, commit *models.Commit) error {
	latest, err := st.LatestCheckpoint(ctx, folderID)
	if err != nil {
		return err
	}
	if latest != nil {
		since, err := st.CountCommitsAfter(ctx, folderID, latest.CommitNumber)
		if err != nil {
			return err
		}
		if since < s.deps.CheckpointWindow {
			return nil
		}
	}
	resources, err := st.CurrentResources(ctx, folderID)
	if err != nil {
		return err
	}
	return st.InsertCheckpoint(ctx, commit.ID, resources)
}
