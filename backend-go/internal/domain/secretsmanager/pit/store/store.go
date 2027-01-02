package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/pit/models"
)

// Store reads a folder's commit history. Commits whose only changes are personal secret overrides are not part of
// the history and are left out of every method.
type Store interface {
	CountByFolder(ctx context.Context, folderID uuid.UUID) (int, error)
	ListByFolder(ctx context.Context, folderID uuid.UUID, opts models.ListOptions) (*models.Page, error)
	ListAuthors(ctx context.Context, folderID uuid.UUID) ([]models.Author, error)

	// FindCommit finds the commit only when its environment belongs to the project and is not pending deletion.
	FindCommit(ctx context.Context, id uuid.UUID, projectID string) (*models.Commit, error)
	// LatestCommitID is the id of the folder's newest commit, scoped like FindCommit.
	LatestCommitID(ctx context.Context, folderID uuid.UUID, projectID string) (*uuid.UUID, error)
	// CommitChanges lists the commit's folder changes and shared secret changes.
	CommitChanges(ctx context.Context, commitID uuid.UUID, projectID string) ([]models.CommitChange, error)
	FolderVersions(ctx context.Context, folderID uuid.UUID, versions []int) ([]models.FolderVersion, error)
	// SecretVersions lists the secret's versions with those numbers, newest first.
	SecretVersions(ctx context.Context, secretID uuid.UUID, versions []int) ([]models.SecretVersion, error)
	// SecretKey is the secret's current key, nil when the secret is gone.
	SecretKey(ctx context.Context, secretID uuid.UUID) (*string, error)
	// FindSecret reads the secret with its tags and the project of its folder.
	FindSecret(ctx context.Context, id uuid.UUID) (*models.Secret, error)
	// ListSecretVersions pages over the joined version, actor and tag rows, newest first, as the TS DAL does;
	// a limit of 0 reads every row.
	ListSecretVersions(ctx context.Context, secretID uuid.UUID, limit, offset int) ([]models.ListedVersion, error)
	FindVersion(ctx context.Context, id uuid.UUID) (*models.VersionRecord, error)
	// LatestVersion is the secret's highest version number when that version sits in folderID.
	LatestVersion(ctx context.Context, folderID, secretID uuid.UUID) (*int, error)
	// RedactVersion also clears the version's blind indexes.
	RedactVersion(ctx context.Context, id uuid.UUID, r models.Redaction) (*models.VersionRecord, error)
	ChildVersions(ctx context.Context, parentIDs []uuid.UUID) ([]models.ChildVersion, error)
	RedactVersions(ctx context.Context, ids []uuid.UUID, r models.Redaction) error
}
