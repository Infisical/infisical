// Package store reads and writes PAM folders and the folder memberships their lifecycle creates and removes.
package store

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/folder/models"
)

// ListFilter selects folders by ID or by holding one of AccountIDs. Both empty lists every folder.
type ListFilter struct {
	FolderIDs      []string
	AccountIDs     []string
	Search         string
	OnlyAccessible bool
}

// Member is an actor's membership on a folder, with the roles it holds.
type Member struct {
	ID        uuid.UUID
	IsActive  bool
	CreatedAt time.Time
	Roles     []Role
}

type Role struct {
	Role        string
	IsTemporary bool
	EndsAt      *time.Time
}

type Actor struct {
	UserID     *uuid.UUID
	IdentityID *uuid.UUID
}

type Store interface {
	Find(ctx context.Context, id uuid.UUID) (*models.Folder, error)
	List(ctx context.Context, projectID string, filter ListFilter) ([]models.Listed, error)
	CountAccounts(ctx context.Context, folderID uuid.UUID) (int, error)
	// CountInOrgTree counts folders of live PAM projects in the root org and its sub-orgs.
	CountInOrgTree(ctx context.Context, rootOrgID uuid.UUID) (int, error)
	// Create returns nil when the project already has a folder with that name.
	Create(ctx context.Context, projectID, name string, description *string) (*models.Folder, error)
	// Update returns nameTaken when another folder of the project already has the new name.
	Update(ctx context.Context, id uuid.UUID, change models.Update) (f *models.Folder, nameTaken bool, err error)
	Delete(ctx context.Context, id uuid.UUID) (*models.Folder, error)

	// LockMember locks and returns the actor's own membership on the folder, nil when it has none.
	LockMember(ctx context.Context, projectID string, folderID uuid.UUID, actor Actor) (*Member, error)
	// AddAdmin creates the actor's admin membership; nil when a concurrent request created it first.
	AddAdmin(ctx context.Context, orgID uuid.UUID, projectID string, folderID uuid.UUID, actor Actor) (*Member, error)
	// MakeAdmin replaces the membership's roles with admin and activates it.
	MakeAdmin(ctx context.Context, membershipID uuid.UUID) error
	DeleteMembers(ctx context.Context, folderID uuid.UUID) error
	// ListAdminRecipients returns the users holding an active admin role on the folder, directly or through a group.
	ListAdminRecipients(ctx context.Context, projectID string, folderID uuid.UUID, now time.Time) ([]Recipient, error)
	FindUser(ctx context.Context, id uuid.UUID) (*Recipient, error)
}

type Recipient struct {
	UserID   uuid.UUID
	Email    string
	Username string
}
