package service

import (
	"context"

	"github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const (
	noAccessRole = "no-access"

	customRoleNeedsRBACMessage = "Failed to assign custom role to identity due to plan RBAC restriction. Upgrade to Infisical Enterprise to assign custom roles."
)

// MetadataEntry is one key and value an identity carries.
type MetadataEntry struct {
	Key, Value string
}

// IdentityMetadata is a stored metadata entry.
type IdentityMetadata struct {
	ID, Key, Value string
}

// IdentityRoleGrants answers what giving an org role to an identity needs.
type IdentityRoleGrants interface {
	// ResolveOrgRole returns the id of the org's custom role the slug names, nil for a built-in role.
	ResolveOrgRole(ctx context.Context, orgID, slug string) (customRoleID *string, err error)
	// AssertCanGrant refuses with the message unless the actor may give the role to an identity.
	AssertCanGrant(ctx context.Context, actor *auth.Identity, role, message string) error
	// AssertCanManageIdentityOf refuses changing the role of an identity linked from the root org unless the
	// actor may link identities there.
	AssertCanManageIdentityOf(ctx context.Context, actor *auth.Identity, identityOrgID string) error
	// CustomRolesAllowed reports the plan's RBAC feature.
	CustomRolesAllowed(ctx context.Context, orgID string) bool
}

// IdentitySeats is the plan's identity limit and the seat count billing keeps.
type IdentitySeats interface {
	// AssertRoomIn counts the org's identities under the seat lock of the transaction and refuses a full plan.
	AssertRoomIn(ctx context.Context, tx *pgtx.Tx, orgID string) error
	// AssertRoom is the same check outside a transaction, as the organization and project routes run it.
	AssertRoom(ctx context.Context, orgID string) error
	// Sync reports the new seat count after the identity is committed.
	Sync(ctx context.Context, orgID string)
	// SyncAll reports the seat count and every meter after an identity is deleted.
	SyncAll(ctx context.Context, orgID string)
}

// IdentityMembershipWriter writes what Access Control owns about an identity, in the identity's transaction.
type IdentityMembershipWriter interface {
	AddOrgMemberIn(ctx context.Context, tx *pgtx.Tx, orgID, identityID, role string, customRoleID *string) error
	ChangeOrgRoleIn(ctx context.Context, tx *pgtx.Tx, orgID, identityID, role string, customRoleID *string) error
	ReplaceMetadataIn(ctx context.Context, tx *pgtx.Tx, orgID, identityID string, metadata []MetadataEntry) ([]IdentityMetadata, error)
}

type CreateIdentityInput struct {
	OrgID               string
	Name                string
	Role                string
	HasDeleteProtection bool
	IsDisabled          bool
	Metadata            []MetadataEntry
}

// IdentityDetails is an identity with its metadata.
type IdentityDetails struct {
	Identity *models.Identity
	Metadata []IdentityMetadata
}

// Create adds an identity to the actor's org with one org role.
func (s *Identities) Create(ctx context.Context, actor *auth.Identity, in CreateIdentityInput) (*IdentityDetails, error) {
	if in.OrgID != actor.OrgID.String() {
		return nil, errutil.Forbidden("Your token is scoped to organization with ID %s, but this resource belongs to a different organization.", actor.OrgID)
	}
	if err := s.deps.Access.AssertOrgAccess(ctx, actor, IdentityActionCreate); err != nil {
		return nil, err
	}
	customRoleID, err := s.deps.Roles.ResolveOrgRole(ctx, in.OrgID, in.Role)
	if err != nil {
		return nil, err
	}
	if customRoleID != nil && !s.deps.Roles.CustomRolesAllowed(ctx, in.OrgID) {
		return nil, errutil.BadRequest(customRoleNeedsRBACMessage)
	}
	if in.Role != noAccessRole {
		if err := s.deps.Roles.AssertCanGrant(ctx, actor, in.Role, "Failed to create identity"); err != nil {
			return nil, err
		}
	}
	identity, err := models.NewIdentity(models.NewIdentityInput{
		Name: in.Name, OrgID: in.OrgID, HasDeleteProtection: in.HasDeleteProtection, IsDisabled: in.IsDisabled,
	}, s.deps.Now())
	if err != nil {
		return nil, err
	}
	metadata := []IdentityMetadata{}
	var stored *models.Identity
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
		// Counted under the seat lock, so concurrent creates cannot pass the limit together.
		if err := s.deps.Seats.AssertRoomIn(ctx, tx, in.OrgID); err != nil {
			return err
		}
		if err := st.Identities.Insert(ctx, identity); err != nil {
			return err
		}
		if err := s.deps.MembershipWriter.AddOrgMemberIn(ctx, tx, in.OrgID, identity.ID(), in.Role, customRoleID); err != nil {
			return err
		}
		if len(in.Metadata) > 0 {
			if metadata, err = s.deps.MembershipWriter.ReplaceMetadataIn(ctx, tx, in.OrgID, identity.ID(), in.Metadata); err != nil {
				return err
			}
		}
		stored, err = st.Identities.FindByIDOnPrimary(ctx, identity.ID())
		if err == nil && stored == nil {
			err = errutil.NotFound("The identity was deleted by another request while this one was in progress.")
		}
		return err
	})
	if err != nil {
		return nil, err
	}
	s.deps.Seats.Sync(ctx, in.OrgID)
	return &IdentityDetails{Identity: stored, Metadata: metadata}, nil
}

// IdentityMetadataReader reads the metadata of identities, keyed by identity ID.
type IdentityMetadataReader interface {
	ListMetadata(ctx context.Context, identityIDs []string) (map[string][]IdentityMetadata, error)
}
