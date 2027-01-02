package models

import (
	"slices"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// GroupMap puts the members of an LDAP group, by CN, into an Infisical group of the org when they
// sign in through LDAP.
type GroupMap struct {
	ID           uuid.UUID
	LdapConfigID uuid.UUID
	// LdapGroupCN is the CN as the directory spells it; see MatchCN.
	LdapGroupCN string
	GroupID     uuid.UUID
}

func NewGroupMap(ldapConfigID uuid.UUID, ldapGroupCN string, groupID uuid.UUID) *GroupMap {
	return &GroupMap{ID: uuid.New(), LdapConfigID: ldapConfigID, LdapGroupCN: ldapGroupCN, GroupID: groupID}
}

// MatchCN picks, of the CNs the directory returned, the one a CN an admin typed names; "" when
// none does. CN equality in LDAP ignores case, so an exact match wins and a match in another case
// counts only when there is one: groups in different containers can have CNs differing only by case.
func MatchCN(requested string, foundCNs []string) (string, error) {
	var candidates []string
	for _, cn := range foundCNs {
		if strings.EqualFold(cn, requested) && !slices.Contains(candidates, cn) {
			candidates = append(candidates, cn)
		}
	}
	switch {
	case slices.Contains(candidates, requested):
		return requested, nil
	case len(candidates) == 1:
		return candidates[0], nil
	case len(candidates) > 1:
		return "", errutil.BadRequest(
			"Multiple LDAP groups match CN '%s' case-insensitively: %s. Enter the exact CN of the intended group.",
			requested, strings.Join(candidates, ", "))
	}
	return "", nil
}

// GroupIDsFor lists the Infisical groups the maps put a member of these LDAP groups in.
func GroupIDsFor(maps []*GroupMap, memberOfCNs []string) []uuid.UUID {
	groupIDs := []uuid.UUID{}
	for _, groupMap := range maps {
		if slices.ContainsFunc(memberOfCNs, func(cn string) bool { return strings.EqualFold(cn, groupMap.LdapGroupCN) }) {
			groupIDs = append(groupIDs, groupMap.GroupID)
		}
	}
	return groupIDs
}
