// Package store reads and writes the organizations table.
package store

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/organizations/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Store lookups return (nil, nil) when the organization does not exist.
type Store interface {
	Create(ctx context.Context, organization *models.Organization) (*models.View, error)
	UpdateSettings(ctx context.Context, id uuid.UUID, patch *models.SettingsPatch) (*models.View, error)
	Delete(ctx context.Context, id uuid.UUID) (*models.View, error)
	// Find reads a root organization or a sub-organization.
	Find(ctx context.Context, id uuid.UUID, from pgtx.ReadFrom) (*models.Organization, error)
	// FindRootOrgID is the organization's own id for a root organization.
	FindRootOrgID(ctx context.Context, id uuid.UUID) (*uuid.UUID, error)
	FindView(ctx context.Context, id uuid.UUID, from pgtx.ReadFrom) (*models.View, error)
	// ListViewsByIDs leaves out the ids that name no organization.
	ListViewsByIDs(ctx context.Context, ids []uuid.UUID) ([]models.View, error)
	// SavePrivilegeSystemUpgrade writes the upgrade only while the stored organization is still on the
	// old privilege system, and reports whether it did.
	SavePrivilegeSystemUpgrade(ctx context.Context, org *models.Organization) (bool, error)
	FindOrganizationBySlug(ctx context.Context, slug string) (*models.DirectoryEntry, error)
	ListOrganizations(ctx context.Context, ids []uuid.UUID, from pgtx.ReadFrom) ([]models.DirectoryEntry, error)
	FindRootOrganization(ctx context.Context, id uuid.UUID) (*models.Organization, error)
	FindRootOrganizationBySlug(ctx context.Context, slug string) (*models.Organization, error)
	FindCreatedAt(ctx context.Context, id uuid.UUID) (*time.Time, error)
	FindRootMfaSettings(ctx context.Context, id uuid.UUID) (*models.MfaSettings, error)
	FindOrganizationSettings(ctx context.Context, id uuid.UUID) (*models.Settings, error)
	FindAiSettings(ctx context.Context, id uuid.UUID) (*models.AiSettings, error)
	UpdateAiSettings(ctx context.Context, id uuid.UUID, settings models.AiSettings) (bool, error)
	ListMfaEnforcingRoots(ctx context.Context, ids []uuid.UUID) ([]models.MfaSettings, error)
	ListOrgNames(ctx context.Context, ids []uuid.UUID, from pgtx.ReadFrom) ([]models.OrganizationName, error)
	ListRootOrgTrees(ctx context.Context, ids []uuid.UUID, from pgtx.ReadFrom) ([]models.OrgTree, error)
	FindUserTokenExpiration(ctx context.Context, id uuid.UUID) (*string, error)
	ListOrgTreeNames(ctx context.Context, id uuid.UUID) ([]models.OrganizationName, error)
	ListAllOrgNames(ctx context.Context) ([]models.OrganizationName, error)
	ListRootOrganizations(ctx context.Context, query models.RootOrganizationsQuery) (models.OrganizationPage, error)
	// ListForInstanceAdmin pages root organizations that have at least one non-ghost user member, by name.
	ListForInstanceAdmin(ctx context.Context, query models.InstanceAdminOrganizationsQuery) (models.InstanceAdminOrganizationPage, error)
	FindSubOrganization(ctx context.Context, rootID, id uuid.UUID) (*models.Organization, error)
	FindSubOrganizationBySlug(ctx context.Context, parentID uuid.UUID, slug string) (*models.Organization, error)
	FindSubOrganizationInRootBySlug(ctx context.Context, rootID uuid.UUID, slug string) (*models.Organization, error)
	ListSubOrganizations(ctx context.Context, query models.SubOrgQuery, orgIDs []uuid.UUID) (models.SubOrgPage, error)
	CountSubOrganizations(ctx context.Context, rootID uuid.UUID) (int, error)
	RenameSubOrganization(ctx context.Context, id uuid.UUID, changes models.SubOrgRename) (*models.Organization, error)
	CountBillableOrgActors(ctx context.Context, id *uuid.UUID) (models.BillableActors, error)
	GetBillableIdentityOwnershipBreakdown(ctx context.Context, id *uuid.UUID) ([]models.IdentityOwnership, error)
	LockBillableActorCount(ctx context.Context, rootID *uuid.UUID) error
}
