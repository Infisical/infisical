package models

import (
	"slices"

	avmodels "github.com/infisical/api/internal/domain/agentvault/agentvault/models"
)

// Item is a bundle, service or skill by id and name.
type Item struct {
	ID   string
	Name string
}

// Missing is what a session on someone's behalf couldn't use.
type Missing struct {
	AccessBundles []Item
	Services      []Item
	Skills        []Item
}

// NothingMissing is the answer for an identity that reaches everything, or a reader who may not see the rest.
func NothingMissing() Missing {
	return Missing{AccessBundles: []Item{}, Services: []Item{}, Skills: []Item{}}
}

// Catalog is the project's bundles, services and skills by name, and the bundles each service and skill is in.
type Catalog struct {
	Bundles        []Item
	Services       []Item
	Skills         []Item
	ServiceBundles map[string][]string
	SkillBundles   map[string][]string
}

// MissingAccess works out, for an identity's delegation, what a session on a subject's behalf can't use. A session
// uses only what both reach the same way: through the same bundle or a grant on the service or skill itself.
type MissingAccess struct {
	catalog  *Catalog
	identity avmodels.Reach
	lacking  []Item
}

func NewMissingAccess(catalog *Catalog, identity avmodels.Reach) *MissingAccess {
	lacking := []Item{}
	for _, b := range catalog.Bundles {
		if !identity.AccessBundles.Contains(b.ID) {
			lacking = append(lacking, b)
		}
	}
	return &MissingAccess{catalog: catalog, identity: identity, lacking: lacking}
}

// Of is what a session on behalf of a subject with this reach couldn't use: the bundles the identity lacks, and the
// services and skills the subject reaches that aren't in one of those and that the identity doesn't share.
func (m *MissingAccess) Of(reach avmodels.Reach) Missing {
	bundles := []Item{}
	for _, b := range m.lacking {
		if reach.AccessBundles.Contains(b.ID) {
			bundles = append(bundles, b)
		}
	}
	shared := m.identity.Intersect(reach)
	return Missing{
		AccessBundles: bundles,
		Services:      m.missingOfKind(m.catalog.Services, m.catalog.ServiceBundles, shared.AccessBundles, shared.GrantedServices, reach.GrantedServices, bundles),
		Skills:        m.missingOfKind(m.catalog.Skills, m.catalog.SkillBundles, shared.AccessBundles, shared.GrantedSkills, reach.GrantedSkills, bundles),
	}
}

func inBundles(bundlesOf map[string][]string, item string, bundleIDs avmodels.IDs) bool {
	for _, id := range bundlesOf[item] {
		if bundleIDs.All || slices.Contains(bundleIDs.IDs, id) {
			return true
		}
	}
	return false
}

func (m *MissingAccess) missingOfKind(items []Item, bundlesOf map[string][]string, sharedBundles, sharedGranted, granted avmodels.IDs, missingBundles []Item) []Item {
	sharedBundleIDs := avmodels.IDs{IDs: sharedBundles.IDs}
	missingIDs := avmodels.IDs{IDs: []string{}}
	for _, b := range missingBundles {
		missingIDs.IDs = append(missingIDs.IDs, b.ID)
	}
	out := []Item{}
	for _, item := range items {
		usable := inBundles(bundlesOf, item.ID, sharedBundleIDs) || (!sharedGranted.All && slices.Contains(sharedGranted.IDs, item.ID))
		if granted.Contains(item.ID) && !usable && !inBundles(bundlesOf, item.ID, missingIDs) {
			out = append(out, item)
		}
	}
	return out
}

// AnyOf keeps the items of all that some subject misses, in catalog order.
func AnyOf(all []Item, missed [][]Item) []Item {
	out := []Item{}
	for _, item := range all {
		if slices.ContainsFunc(missed, func(items []Item) bool { return slices.Contains(items, item) }) {
			out = append(out, item)
		}
	}
	return out
}

// Lacking is the bundles the identity can't use.
func (m *MissingAccess) Lacking() []Item { return m.lacking }
