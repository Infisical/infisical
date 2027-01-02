// Package store persists PAM sessions (pam_sessions) and their recording chunks
// (pam_session_event_chunks).
package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/pamsession/models"
)

// ListFilter selects the sessions a caller may see. An actor sees the sessions of the folders and
// accounts it may view sessions in; a product admin also sees sessions whose account was deleted.
type ListFilter struct {
	FolderIDs       []uuid.UUID
	AccountIDs      []uuid.UUID
	IncludeOrphaned bool
	Search          string
	Status          *models.Status
	Offset          int
	Limit           int
}

// Store reads and moves PAM sessions. Lookups return (nil, nil) when absent.
type Store interface {
	Create(ctx context.Context, session *models.Session) (*models.Session, error)
	FindByID(ctx context.Context, id uuid.UUID) (*models.Listed, error)
	// FindByIDFromPrimary reads past replica lag, for a check that guards a write just made elsewhere.
	FindByIDFromPrimary(ctx context.Context, id uuid.UUID) (*models.Session, error)
	ListAccessible(ctx context.Context, projectID string, filter ListFilter) ([]models.Listed, int, error)
	ListLiveByOrgsAndUsers(ctx context.Context, orgIDs []uuid.UUID, userIDs []uuid.UUID) ([]*models.Session, error)

	// Activate, End and Terminate move a live session and return it; nil when it was not live
	// (or, for Activate, not Starting), so concurrent callers apply the move once.
	Activate(ctx context.Context, id uuid.UUID) (*models.Session, error)
	End(ctx context.Context, id uuid.UUID) (*models.Session, error)
	Terminate(ctx context.Context, id uuid.UUID) (*models.Session, error)
	// Delete removes a session whose launch failed before the actor could use it.
	Delete(ctx context.Context, id uuid.UUID) error

	// ClaimRecordingSecrets stores the wrapped key and upload-token hash unless a key is already
	// there, and returns whichever key is stored; found is false when the session does not exist.
	ClaimRecordingSecrets(ctx context.Context, id uuid.UUID, encryptedKey, uploadTokenHash []byte) (stored []byte, found bool, err error)

	CountLiveWebSessions(ctx context.Context, userID uuid.UUID, projectID string) (int, error)
	EndExpiredWebSessions(ctx context.Context, userID uuid.UUID, projectID string) (int, error)
	CountLiveCLISessionsForOwner(ctx context.Context, owner models.Owner, rootOrgID uuid.UUID) (int, error)
	CountLivePostgresRecordingInOrgTree(ctx context.Context, rootOrgID uuid.UUID) (int, error)
}

// ChunkStore reads and appends recording chunks. Lookups return (nil, nil) when absent.
type ChunkStore interface {
	ListBySession(ctx context.Context, sessionID uuid.UUID) ([]models.Chunk, error)
	ListBySessionPage(ctx context.Context, sessionID uuid.UUID, offset, limit int) ([]models.Chunk, error)
	FindByIndex(ctx context.Context, sessionID uuid.UUID, chunkIndex int) (*models.Chunk, error)
	// InsertIgnoreDuplicate reports false when the (session, index) chunk was already stored.
	InsertIgnoreDuplicate(ctx context.Context, chunk models.Chunk) (bool, error)
	SumPostgresBytesInOrgTree(ctx context.Context, rootOrgID uuid.UUID) (int64, error)
	SumPostgresBytesBySession(ctx context.Context, sessionID uuid.UUID) (int64, error)
}
