package models

import "slices"

// Resource types of a grant on one Agent Vault resource, stored in memberships.scopeResourceType.
const (
	ResourceTypeAccessBundle = "agent-vault-access-bundle"
	ResourceTypeService      = "agent-vault-service"
	ResourceTypeSkill        = "agent-vault-skill"
)

// GrantResourceTypes are the resource types an actor's reach is read from.
var GrantResourceTypes = []string{ResourceTypeAccessBundle, ResourceTypeService, ResourceTypeSkill}

// ResourceGrant is one membership an actor holds on an Agent Vault resource, directly or through a group.
type ResourceGrant struct {
	ResourceType string
	ResourceID   string
	IsActive     bool
	ViaGroupID   *string
}

// IDs is a set of resource IDs, or every resource when All is set.
type IDs struct {
	All bool
	IDs []string
}

// AllIDs reaches every resource of its kind.
func AllIDs() IDs { return IDs{All: true} }

// Some reaches only the given IDs.
func Some(ids []string) IDs { return IDs{IDs: append([]string{}, ids...)} }

// Contains reports whether id is reached.
func (s IDs) Contains(id string) bool { return s.All || slices.Contains(s.IDs, id) }

// Intersect keeps what both sets reach.
func (s IDs) Intersect(other IDs) IDs {
	switch {
	case s.All:
		return other
	case other.All:
		return s
	}
	kept := []string{}
	for _, id := range s.IDs {
		if slices.Contains(other.IDs, id) {
			kept = append(kept, id)
		}
	}
	return IDs{IDs: kept}
}

// Reach is what an actor reaches in one Agent Vault project: the bundles, and the services and skills granted on
// their own.
type Reach struct {
	AccessBundles   IDs
	GrantedServices IDs
	GrantedSkills   IDs
}

// EverythingReach is an admin's reach.
func EverythingReach() Reach {
	return Reach{AccessBundles: AllIDs(), GrantedServices: AllIDs(), GrantedSkills: AllIDs()}
}

// ReachesNothing reports whether the actor reaches no bundle, service or skill.
func (r Reach) ReachesNothing() bool {
	return !r.AccessBundles.All && len(r.AccessBundles.IDs) == 0 &&
		!r.GrantedServices.All && len(r.GrantedServices.IDs) == 0 &&
		!r.GrantedSkills.All && len(r.GrantedSkills.IDs) == 0
}

// Intersect keeps what both reaches hold, kind by kind, for a session minted on a user's behalf.
func (r Reach) Intersect(other Reach) Reach {
	return Reach{
		AccessBundles:   r.AccessBundles.Intersect(other.AccessBundles),
		GrantedServices: r.GrantedServices.Intersect(other.GrantedServices),
		GrantedSkills:   r.GrantedSkills.Intersect(other.GrantedSkills),
	}
}

// HeldGrants sorts live grants by kind. A grant through a group counts only while the group confers a live role in
// the project.
func HeldGrants(grants []ResourceGrant, liveGroupIDs []string) Reach {
	byType := map[string][]string{}
	for _, grant := range grants {
		if !grant.IsActive {
			continue
		}
		if grant.ViaGroupID != nil && !slices.Contains(liveGroupIDs, *grant.ViaGroupID) {
			continue
		}
		if !slices.Contains(byType[grant.ResourceType], grant.ResourceID) {
			byType[grant.ResourceType] = append(byType[grant.ResourceType], grant.ResourceID)
		}
	}
	return Reach{
		AccessBundles:   Some(byType[ResourceTypeAccessBundle]),
		GrantedServices: Some(byType[ResourceTypeService]),
		GrantedSkills:   Some(byType[ResourceTypeSkill]),
	}
}
