package models

import (
	"slices"
	"sort"
	"strings"

	member "github.com/infisical/api/internal/domain/agentvault/member/models"
)

// NamedRef is a bundle or group by id and name.
type NamedRef struct {
	ID   string
	Name string
}

// OtherAccess is how a member reaches a resource besides their own direct grant.
type OtherAccess struct {
	IsAdmin       bool
	AccessBundles []NamedRef
	Groups        []NamedRef
}

// AccessFacts is what the other access of a resource's members is read from.
type AccessFacts struct {
	// Bundles holds the resource, by name.
	Bundles []NamedRef
	// BundleHolders maps a bundle id to the actor keys with an active grant on it.
	BundleHolders map[string][]string
	// ItemGroupIDs are the groups with an active grant on the resource.
	ItemGroupIDs []string
	// MemberGroups maps a user's or identity's key to the groups it is in.
	MemberGroups map[string][]string
	// LiveGroupIDs are the groups holding a live role in the project.
	LiveGroupIDs []string
	// AdminKeys are the actors holding a live role that reaches every bundle.
	AdminKeys  []string
	GroupNames map[string]string
}

// For returns the member's other access. A group counts for its members only while it holds a live project role.
func (f *AccessFacts) For(actor member.Ref) OtherAccess {
	groups := []string{}
	for _, id := range f.MemberGroups[actor.Key()] {
		if slices.Contains(f.LiveGroupIDs, id) {
			groups = append(groups, id)
		}
	}
	holders := []string{actor.Key()}
	for _, id := range groups {
		holders = append(holders, member.Ref{Type: member.TypeGroup, ID: id}.Key())
	}
	out := OtherAccess{AccessBundles: []NamedRef{}, Groups: []NamedRef{}}
	for _, key := range holders {
		out.IsAdmin = out.IsAdmin || slices.Contains(f.AdminKeys, key)
	}
	for _, bundle := range f.Bundles {
		if slices.ContainsFunc(holders, func(key string) bool { return slices.Contains(f.BundleHolders[bundle.ID], key) }) {
			out.AccessBundles = append(out.AccessBundles, bundle)
		}
	}
	for _, id := range groups {
		if slices.Contains(f.ItemGroupIDs, id) {
			out.Groups = append(out.Groups, NamedRef{ID: id, Name: f.GroupNames[id]})
		}
	}
	sort.SliceStable(out.Groups, func(i, j int) bool {
		return strings.ToLower(out.Groups[i].Name) < strings.ToLower(out.Groups[j].Name)
	})
	return out
}
