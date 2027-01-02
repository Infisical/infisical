package searchresource

import (
	"slices"
	"unicode/utf16"

	"github.com/infisical/api/internal/platform/errutil"
)

// RoleKey is one role a membership holds, as the columns a role search can read.
type RoleKey struct {
	// Role is the built-in role name, or "custom".
	Role string
	// CustomRoleSlug and CustomRoleName are nil for a built-in role.
	CustomRoleSlug *string
	CustomRoleName *string
}

// RoleColumn names a RoleKey column a listing lets its role term search.
type RoleColumn string

const (
	RoleColumnRole           RoleColumn = "role"
	RoleColumnCustomRoleSlug RoleColumn = "customRoleSlug"
	RoleColumnCustomRoleName RoleColumn = "customRoleName"
)

func (r RoleKey) column(column RoleColumn) *string {
	switch column {
	case RoleColumnCustomRoleSlug:
		return r.CustomRoleSlug
	case RoleColumnCustomRoleName:
		return r.CustomRoleName
	}
	return &r.Role
}

type membershipTerms struct {
	name *Condition
	role *Condition
}

func (t membershipTerms) empty() bool { return t.name == nil && t.role == nil }

func membershipTermsOf(attributes []Attribute) (membershipTerms, error) {
	var terms membershipTerms
	for _, attribute := range attributes {
		condition := attribute.Condition
		switch attribute.Name {
		case "name":
			terms.name = &condition
		case "role":
			terms.role = &condition
		default:
			return terms, errutil.BadRequest("Invalid %s provided", attribute.Name)
		}
	}
	return terms, nil
}

// MembershipSearch is a Filter over memberships, searchable by "name" and "role", for listings
// that filter in memory because a membership's roles come from several sources.
type MembershipSearch struct {
	required    membershipTerms
	anyOf       []membershipTerms
	roleColumns []RoleColumn
}

// CompileMembershipSearch checks the filter only names "name" and "role". roleColumns are the
// role columns this listing searches.
func CompileMembershipSearch(filter Filter, roleColumns []RoleColumn) (*MembershipSearch, error) {
	required, err := membershipTermsOf(filter.Attributes)
	if err != nil {
		return nil, err
	}
	search := &MembershipSearch{required: required, roleColumns: roleColumns}
	for _, alternative := range filter.Or {
		terms, err := membershipTermsOf(alternative.Attributes)
		if err != nil {
			return nil, err
		}
		if !terms.empty() {
			search.anyOf = append(search.anyOf, terms)
		}
	}
	return search, nil
}

// ReferencesRole reports whether any term reads a role, so the caller knows to load roles.
func (s *MembershipSearch) ReferencesRole() bool {
	return s.required.role != nil ||
		slices.ContainsFunc(s.anyOf, func(terms membershipTerms) bool { return terms.role != nil })
}

func (s *MembershipSearch) holds(terms membershipTerms, name string, role *RoleKey) (bool, error) {
	if terms.name != nil {
		ok, err := terms.name.Matches([]*string{&name})
		if err != nil || !ok {
			return false, err
		}
	}
	if terms.role == nil {
		return true, nil
	}
	if role == nil {
		return false, nil
	}
	values := make([]*string, len(s.roleColumns))
	for i, column := range s.roleColumns {
		values[i] = role.column(column)
	}
	return terms.role.Matches(values)
}

// Matches checks one membership name with one of its roles; role is nil when roles are not loaded.
func (s *MembershipSearch) Matches(name string, role *RoleKey) (bool, error) {
	ok, err := s.holds(s.required, name, role)
	if err != nil || !ok {
		return false, err
	}
	if len(s.anyOf) == 0 {
		return true, nil
	}
	for _, terms := range s.anyOf {
		ok, err := s.holds(terms, name, role)
		if err != nil || ok {
			return ok, err
		}
	}
	return false, nil
}

// PassingRoles returns the roles under which the membership passes the search and whether it
// passes at all. A membership passes when one single role meets every term; a search with no role
// term keeps all roles.
func (s *MembershipSearch) PassingRoles(name string, roles []RoleKey) ([]RoleKey, bool, error) {
	if !s.ReferencesRole() {
		ok, err := s.Matches(name, nil)
		if err != nil || !ok {
			return nil, false, err
		}
		return roles, true, nil
	}
	var passing []RoleKey
	for _, role := range roles {
		ok, err := s.Matches(name, &role)
		if err != nil {
			return nil, false, err
		}
		if ok {
			passing = append(passing, role)
		}
	}
	return passing, len(passing) > 0, nil
}

// CompareText orders text by UTF-16 code unit, the order the TS listings sort in.
func CompareText(a, b string) int {
	return slices.Compare(utf16.Encode([]rune(a)), utf16.Encode([]rune(b)))
}

// RoleSortKey is the lowest slug (or built-in name) among roles, nil when there are none.
func RoleSortKey(roles []RoleKey) *string {
	var lowest *string
	for _, role := range roles {
		key := role.Role
		if role.CustomRoleSlug != nil {
			key = *role.CustomRoleSlug
		}
		if lowest == nil || CompareText(key, *lowest) < 0 {
			lowest = &key
		}
	}
	return lowest
}

// SortByKey returns rows ordered by key, nil keys last in either direction, ties by id ascending.
func SortByKey[T any](rows []T, id func(T) string, key func(T) *string, descending bool) []T {
	sign := 1
	if descending {
		sign = -1
	}
	sorted := slices.Clone(rows)
	slices.SortStableFunc(sorted, func(a, b T) int {
		keyA, keyB := key(a), key(b)
		switch {
		case keyA == nil && keyB != nil:
			return 1
		case keyA != nil && keyB == nil:
			return -1
		case keyA != nil && keyB != nil:
			if order := CompareText(*keyA, *keyB); order != 0 {
				return sign * order
			}
		}
		return CompareText(id(a), id(b))
	})
	return sorted
}

// Page returns the rows from offset on, at most limit of them; a zero limit means no limit.
func Page[T any](rows []T, limit, offset int) []T {
	start := min(max(offset, 0), len(rows))
	end := len(rows)
	if limit > 0 {
		end = min(start+limit, end)
	}
	return rows[start:end]
}
