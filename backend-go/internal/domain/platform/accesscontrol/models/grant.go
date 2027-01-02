package models

import "github.com/infisical/api/internal/platform/permission/casl"

// CustomSlug is the stored role slug of every custom role. Additional privileges are read as custom too.
const CustomSlug = "custom"

// Grant is one thing an actor holds: a built-in role, named by its slug, or custom rules.
type Grant struct {
	slug        string
	packedRules []byte
}

func RestoreGrant(slug string, packedRules []byte) Grant {
	return Grant{slug: slug, packedRules: packedRules}
}

func CustomGrant(packedRules []byte) Grant {
	return Grant{slug: CustomSlug, packedRules: packedRules}
}

func (g Grant) IsCustom() bool { return g.slug == CustomSlug }

// IsBuiltIn reports whether the grant is the built-in role slug. A custom role never matches, whatever
// it is called.
func (g Grant) IsBuiltIn(slug string) bool { return !g.IsCustom() && g.slug == slug }

// BuiltInSlug returns the built-in role slug; ok is false for a custom grant.
func (g Grant) BuiltInSlug() (slug string, ok bool) {
	if g.IsCustom() {
		return "", false
	}
	return g.slug, true
}

// CustomRules returns the rules a custom grant carries, and none for a built-in one.
func (g Grant) CustomRules() ([]casl.Rule, error) {
	if !g.IsCustom() {
		return nil, nil
	}
	return casl.UnpackRules(g.packedRules)
}

// PackedRules is the stored form of a custom grant's rules; nil for a built-in one.
func (g Grant) PackedRules() []byte {
	if !g.IsCustom() {
		return nil
	}
	return g.packedRules
}
