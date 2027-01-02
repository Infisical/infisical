// Package store persists folder commits, their changes, and the folder and folder-tree checkpoints that
// let a folder's state at any commit be rebuilt without replaying its whole history.
package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/foldercommit/models"
)

// Folder is the part of a secret_folders row commits need.
type Folder struct {
	ID         uuid.UUID
	EnvID      uuid.UUID
	ParentID   *uuid.UUID
	Name       string
	IsReserved bool
	ProjectID  string
}

// Checkpoint is a folder or folder-tree checkpoint with the number of the commit it was taken at.
type Checkpoint struct {
	ID             uuid.UUID
	FolderCommitID uuid.UUID
	CommitNumber   int64
}

// CurrentResource is the latest version of one resource of a folder; exactly one id is set.
type CurrentResource struct {
	SecretVersionID *uuid.UUID
	FolderVersionID *uuid.UUID
}

// TreeEntry is the latest commit of one folder when a tree checkpoint was taken.
type TreeEntry struct {
	FolderID       uuid.UUID
	FolderCommitID uuid.UUID
	CommitNumber   int64
}

// SecretVersion is one secret_versions_v2 row with its tag ids, still encrypted.
type SecretVersion struct {
	ID               uuid.UUID
	SecretID         uuid.UUID
	Version          int
	Key              string
	EncryptedValue   []byte
	EncryptedComment []byte
	SkipMultiline    *bool
	Metadata         []byte
	TagIDs           []uuid.UUID
}

type NewCommit struct {
	Actor    models.Actor
	Message  *string
	FolderID uuid.UUID
	EnvID    uuid.UUID
}

// Store persists commits and checkpoints. Lookups return (nil, nil) when nothing matches. Commits whose
// folder lives in an environment pending deletion are still found: history reads scope by project instead.
type Store interface {
	FindFolder(ctx context.Context, id uuid.UUID) (*Folder, error)
	// EnvFolders lists every folder of the environment, reserved ones included.
	EnvFolders(ctx context.Context, envID uuid.UUID) ([]Folder, error)
	// LatestFolderVersionName is the name in the folder's newest version, nil when it has none.
	LatestFolderVersionName(ctx context.Context, folderID uuid.UUID) (*string, error)

	InsertCommit(ctx context.Context, commit NewCommit) (*models.Commit, error)
	InsertChanges(ctx context.Context, commitID uuid.UUID, changes []models.Change) error
	FindCommit(ctx context.Context, id uuid.UUID) (*models.Commit, error)
	// FindProjectCommit finds the commit only when its environment belongs to the project and is not pending deletion.
	FindProjectCommit(ctx context.Context, id uuid.UUID, projectID string) (*models.Commit, error)
	// LatestProjectCommit is LatestCommit restricted the same way.
	LatestProjectCommit(ctx context.Context, folderID uuid.UUID, projectID string) (*models.Commit, error)
	LatestCommit(ctx context.Context, folderID uuid.UUID) (*models.Commit, error)
	LatestEnvCommit(ctx context.Context, envID uuid.UUID) (*models.Commit, error)
	// LatestCommitsOf returns the newest commit of each folder that has one.
	LatestCommitsOf(ctx context.Context, folderIDs []uuid.UUID) ([]models.Commit, error)
	CountCommitsAfter(ctx context.Context, folderID uuid.UUID, commitNumber int64) (int, error)
	CountEnvCommitsAfter(ctx context.Context, envID uuid.UUID, commitNumber int64) (int, error)
	// ReplayChanges returns the shared-resource changes of the folder's commits numbered in (after, upTo],
	// one slice per commit in commit order.
	ReplayChanges(ctx context.Context, folderID uuid.UUID, after, upTo int64) ([][]models.ResourceChange, error)

	// CurrentResources lists the latest version of each subfolder and of each shared secret in the folder.
	CurrentResources(ctx context.Context, folderID uuid.UUID) ([]CurrentResource, error)
	// LatestCheckpoint is the folder's most recently created checkpoint.
	LatestCheckpoint(ctx context.Context, folderID uuid.UUID) (*Checkpoint, error)
	// NearestCheckpoint is the folder's checkpoint with the highest commit number not above commitNumber.
	NearestCheckpoint(ctx context.Context, folderID uuid.UUID, commitNumber int64) (*Checkpoint, error)
	CheckpointResources(ctx context.Context, checkpointID uuid.UUID) ([]models.Resource, error)
	InsertCheckpoint(ctx context.Context, commitID uuid.UUID, resources []CurrentResource) error

	// LatestTreeCheckpoint is the environment's most recently created tree checkpoint.
	LatestTreeCheckpoint(ctx context.Context, envID uuid.UUID) (*Checkpoint, error)
	InsertTreeCheckpoint(ctx context.Context, commitID uuid.UUID, entries []TreeEntry) error

	// SecretVersionAndPrevious returns the version and the one before it of the same secret, either nil when absent.
	SecretVersionAndPrevious(ctx context.Context, versionID uuid.UUID) (current, previous *SecretVersion, err error)
}
