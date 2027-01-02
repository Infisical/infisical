package service

import (
	"context"
	"net/http"

	"github.com/google/uuid"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	eventmodels "github.com/infisical/api/internal/domain/platform/userfederation/scimtoken/models"
)

// OrgUserMember is a user's org membership as SCIM deletion sees it.
type OrgUserMember struct {
	MembershipID uuid.UUID
	OrgID        uuid.UUID
	ScimEnabled  bool
	IsActive     bool
	Email        *string
	FirstName    *string
	LastName     *string
}

// MemberRemover takes a user out of an org, its sub-orgs, their groups and projects.
type MemberRemover interface {
	// FindOrgUserMember returns nil when the org has no user membership with the id.
	FindOrgUserMember(ctx context.Context, orgID, membershipID uuid.UUID) (*OrgUserMember, error)
	RemoveOrgUserMember(ctx context.Context, orgID, membershipID uuid.UUID) error
}

// DeleteUser deprovisions an org member. An id that names no member is recorded and answered as a success, as
// identity providers retry a delete they see fail.
func (s *Service) DeleteUser(ctx context.Context, orgID uuid.UUID, orgMembershipID string) error {
	var member *OrgUserMember
	if id, ok := parseUUIDv4(orgMembershipID); ok {
		var err error
		if member, err = s.deps.Remover.FindOrgUserMember(ctx, orgID, id); err != nil {
			return err
		}
	}
	if member == nil {
		return s.deps.Events.RecordEvent(ctx, orgID, eventmodels.EventDeleteUser, map[string]any{
			"deleted": false, "orgMembershipId": orgMembershipID, "detail": "No matching organization membership; nothing was deleted",
		})
	}
	if !member.ScimEnabled {
		return &Refusal{Status: http.StatusForbidden, Detail: "SCIM is disabled for the organization"}
	}

	if err := s.deps.Remover.RemoveOrgUserMember(ctx, member.OrgID, member.MembershipID); err != nil {
		return err
	}
	s.deps.Usage.SyncSeats(ctx, member.OrgID.String())
	s.deps.Usage.Emit(ctx, member.OrgID.String(), licensemodels.MeterSecretIdentities)
	s.deps.Usage.Emit(ctx, member.OrgID.String(), licensemodels.MeterPamIdentities)

	return s.deps.Events.RecordEvent(ctx, orgID, eventmodels.EventDeleteUser, map[string]any{
		"deleted": true, "firstName": member.FirstName, "email": member.Email, "lastName": member.LastName, "active": member.IsActive,
	})
}
