package service

import (
	"context"
	"errors"
	"fmt"
	"net/http"

	"github.com/google/uuid"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/scimdirectory/models"
	eventmodels "github.com/infisical/api/internal/domain/platform/userfederation/scimtoken/models"
)

const (
	createPlanRefusal = "Failed to create a SCIM group due to plan restriction. Upgrade plan to create a SCIM group."
	updatePlanRefusal = "Failed to update SCIM group due to plan restriction. Upgrade plan to update SCIM group."
)

type License interface {
	GetPlan(ctx context.Context, orgID uuid.UUID) *licensemodels.Plan
}

// GroupState is what the identity provider says a group is: its name and the org memberships in it.
// Membership ids that are not user memberships of the org are dropped by the writer.
type GroupState struct {
	Name          string
	MembershipIDs []string
}

// GroupWrite is a group as stored after a write, with its members in the org.
type GroupWrite struct {
	Group   models.Group
	Members []models.GroupMember
}

// ErrGroupNameTaken is a write that would give the org two groups with one name.
var ErrGroupNameTaken = errors.New("group name taken")

// GroupWriter writes an org's groups and their user members in one transaction each. Invited members of a
// group the org maps to a role get that role.
type GroupWriter interface {
	// CreateGroup returns the group with the members it added.
	CreateGroup(ctx context.Context, orgID, rootOrgID uuid.UUID, state GroupState) (*GroupWrite, error)
	// UpdateGroup takes the group's SCIM lock, reads it and its members in the org, and applies the state decide
	// returns for them. It returns nil when the org owns no such group.
	UpdateGroup(ctx context.Context, orgID, rootOrgID, groupID uuid.UUID, decide func(models.Group, []models.GroupMember) (GroupState, error)) (*GroupWrite, error)
	// DeleteGroup returns the deleted group, or nil when the org owns no such group.
	DeleteGroup(ctx context.Context, orgID, groupID uuid.UUID) (*models.Group, error)
}

func groupNotFound() error { return &Refusal{Status: http.StatusNotFound, Detail: "Group Not Found"} }

func groupNameTaken(name, scimType string) error {
	return &Refusal{Status: http.StatusConflict, Detail: fmt.Sprintf("Group with name '%s' already exists in the organization", name), ScimType: scimType}
}

func (s *Service) assertGroupsPlan(ctx context.Context, orgID uuid.UUID, refusal string) error {
	return s.deps.License.GetPlan(ctx, orgID).AssertWithMessage(licensemodels.FeatureGroups, refusal)
}

// findWritableGroupOrg returns the org's root, which group membership changes lock on. Groups may belong to a sub-org.
func (s *Service) findWritableGroupOrg(ctx context.Context, orgID uuid.UUID) (uuid.UUID, error) {
	org, err := s.deps.Organizations.FindScimOrg(ctx, orgID)
	if err != nil {
		return uuid.Nil, err
	}
	if org == nil {
		return uuid.Nil, &Refusal{Status: http.StatusNotFound, Detail: "Organization Not Found"}
	}
	if err := assertEnabled(org); err != nil {
		return uuid.Nil, err
	}
	return org.RootOrgID, nil
}

func (s *Service) CreateGroup(ctx context.Context, orgID uuid.UUID, displayName string, membershipIDs []string) (*GroupWrite, error) {
	if err := s.assertGroupsPlan(ctx, orgID, createPlanRefusal); err != nil {
		return nil, err
	}
	rootOrgID, err := s.findWritableGroupOrg(ctx, orgID)
	if err != nil {
		return nil, err
	}
	written, err := s.deps.Groups.CreateGroup(ctx, orgID, rootOrgID, GroupState{Name: displayName, MembershipIDs: membershipIDs})
	if errors.Is(err, ErrGroupNameTaken) {
		return nil, groupNameTaken(displayName, "")
	}
	if err != nil {
		return nil, err
	}
	event := map[string]any{"groupName": written.Group.Name, "numberOfMembers": len(written.Members)}
	if err := s.deps.Events.RecordEvent(ctx, orgID, eventmodels.EventCreateGroup, event); err != nil {
		return nil, err
	}
	return written, nil
}

func (s *Service) ReplaceGroup(ctx context.Context, orgID uuid.UUID, groupID, displayName string, membershipIDs []string) (*GroupWrite, error) {
	state := GroupState{Name: displayName, MembershipIDs: membershipIDs}
	written, err := s.updateGroup(ctx, orgID, groupID, func(models.Group, []models.GroupMember) (GroupState, error) { return state, nil })
	if err != nil {
		return nil, err
	}
	event := map[string]any{"groupName": written.Group.Name, "numberOfMembers": len(written.Members)}
	if err := s.deps.Events.RecordEvent(ctx, orgID, eventmodels.EventReplaceGroup, event); err != nil {
		return nil, err
	}
	return written, nil
}

// PatchGroup applies SCIM patch operations to the group as the identity provider sees it: its name and the org
// memberships of its members.
func (s *Service) PatchGroup(ctx context.Context, orgID uuid.UUID, groupID string, operations []models.PatchOperation) (*GroupWrite, error) {
	written, err := s.updateGroup(ctx, orgID, groupID, func(group models.Group, members []models.GroupMember) (GroupState, error) {
		return patchGroupState(group, members, operations)
	})
	if err != nil {
		return nil, err
	}
	event := map[string]any{"groupName": written.Group.Name, "numberOfMembers": len(written.Members)}
	if err := s.deps.Events.RecordEvent(ctx, orgID, eventmodels.EventUpdateGroup, event); err != nil {
		return nil, err
	}
	return written, nil
}

func (s *Service) updateGroup(ctx context.Context, orgID uuid.UUID, groupID string, decide func(models.Group, []models.GroupMember) (GroupState, error)) (*GroupWrite, error) {
	if err := s.assertGroupsPlan(ctx, orgID, updatePlanRefusal); err != nil {
		return nil, err
	}
	rootOrgID, err := s.findWritableGroupOrg(ctx, orgID)
	if err != nil {
		return nil, err
	}
	id, ok := parseUUIDv4(groupID)
	if !ok {
		return nil, groupNotFound()
	}
	var wantedName string
	written, err := s.deps.Groups.UpdateGroup(ctx, orgID, rootOrgID, id, func(group models.Group, members []models.GroupMember) (GroupState, error) {
		state, err := decide(group, members)
		wantedName = state.Name
		return state, err
	})
	if errors.Is(err, ErrGroupNameTaken) {
		return nil, groupNameTaken(wantedName, "uniqueness")
	}
	if err != nil {
		return nil, err
	}
	if written == nil {
		return nil, groupNotFound()
	}
	return written, nil
}

func patchGroupState(group models.Group, members []models.GroupMember, operations []models.PatchOperation) (GroupState, error) {
	refs := make([]any, len(members))
	for i, member := range members {
		refs[i] = map[string]any{"value": member.MembershipID.String()}
	}
	resource := map[string]any{
		"schemas":     []any{"urn:ietf:params:scim:schemas:core:2.0:Group"},
		"id":          group.ID.String(),
		"displayName": group.Name,
		"members":     refs,
		"meta":        map[string]any{"resourceType": "Group"},
	}
	if err := models.ApplyPatch(resource, operations); err != nil {
		var patchErr *models.PatchError
		if errors.As(err, &patchErr) {
			return GroupState{}, &Refusal{Status: http.StatusBadRequest, Detail: patchErr.Message, ScimType: patchErr.ScimType}
		}
		return GroupState{}, err
	}
	name, ok := resource["displayName"].(string)
	if !ok {
		return GroupState{}, &Refusal{Status: http.StatusBadRequest, Detail: "displayName must be a string", ScimType: "invalidValue"}
	}
	state := GroupState{Name: name}
	patched, _ := resource["members"].([]any)
	for _, member := range patched {
		object, _ := member.(map[string]any)
		if value, ok := object["value"].(string); ok {
			state.MembershipIDs = append(state.MembershipIDs, value)
		}
	}
	return state, nil
}

// DeleteGroup deletes one of the org's groups. Identity providers retry deletes, so a group that is already gone
// is a success the SCIM event log records as such.
func (s *Service) DeleteGroup(ctx context.Context, orgID uuid.UUID, groupID string) error {
	if _, err := s.findWritableGroupOrg(ctx, orgID); err != nil {
		return err
	}
	var deleted *models.Group
	if id, ok := parseUUIDv4(groupID); ok {
		var err error
		if deleted, err = s.deps.Groups.DeleteGroup(ctx, orgID, id); err != nil {
			return err
		}
	}
	event := map[string]any{"deleted": false, "groupId": groupID, "detail": "No matching group; nothing was deleted"}
	if deleted != nil {
		event = map[string]any{"deleted": true, "groupName": deleted.Name}
	}
	return s.deps.Events.RecordEvent(ctx, orgID, eventmodels.EventDeleteGroup, event)
}
