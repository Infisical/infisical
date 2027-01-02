package searchresource_test

import (
	"net/http"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/searchresource"
)

var allRoleColumns = []searchresource.RoleColumn{
	searchresource.RoleColumnCustomRoleName, searchresource.RoleColumnCustomRoleSlug, searchresource.RoleColumnRole,
}

var slugRoleColumns = []searchresource.RoleColumn{searchresource.RoleColumnCustomRoleSlug, searchresource.RoleColumnRole}

func builtIn(role string) searchresource.RoleKey { return searchresource.RoleKey{Role: role} }

func custom(slug, name string) searchresource.RoleKey {
	return searchresource.RoleKey{Role: "custom", CustomRoleSlug: &slug, CustomRoleName: &name}
}

func compile(t *testing.T, raw string, columns []searchresource.RoleColumn) *searchresource.MembershipSearch {
	t.Helper()
	search, err := searchresource.CompileMembershipSearch(filter(t, raw), columns)
	require.NoError(t, err)
	return search
}

func passing(t *testing.T, search *searchresource.MembershipSearch, name string, roles ...searchresource.RoleKey) ([]searchresource.RoleKey, bool) {
	t.Helper()
	kept, ok, err := search.PassingRoles(name, roles)
	require.NoError(t, err)
	return kept, ok
}

func TestPassingRoles_OneRoleMustMeetEveryTerm(t *testing.T) {
	search := compile(t, `{"role":{"$neq":"admin"},"$or":[{"role":"viewer"},{"name":{"$contains":"zeta"}}]}`, allRoleColumns)

	kept, ok := passing(t, search, "alpha", builtIn("admin"), builtIn("viewer"))
	assert.True(t, ok)
	assert.Equal(t, []searchresource.RoleKey{builtIn("viewer")}, kept)

	kept, ok = passing(t, search, "Zeta-1", builtIn("admin"), builtIn("member"))
	assert.True(t, ok)
	assert.Equal(t, []searchresource.RoleKey{builtIn("member")}, kept)

	_, ok = passing(t, search, "alpha", builtIn("admin"), builtIn("member"))
	assert.False(t, ok)
}

func TestPassingRoles_NeqOnBuiltInRoleReadsRoleColumnNotNullSlug(t *testing.T) {
	search := compile(t, `{"role":{"$neq":"member"}}`, slugRoleColumns)

	_, ok := passing(t, search, "bot", builtIn("member"))
	assert.False(t, ok)
	kept, ok := passing(t, search, "bot", custom("deployer", "Deployer"))
	assert.True(t, ok)
	assert.Equal(t, []searchresource.RoleKey{custom("deployer", "Deployer")}, kept)
}

func TestPassingRoles_RoleNameOnlyWhereSearched(t *testing.T) {
	role := custom("deployer", "Release Manager")
	_, ok := passing(t, compile(t, `{"role":{"$contains":"release"}}`, allRoleColumns), "bot", role)
	assert.True(t, ok)
	_, ok = passing(t, compile(t, `{"role":{"$contains":"release"}}`, slugRoleColumns), "bot", role)
	assert.False(t, ok)
}

func TestPassingRoles_NoRoleTermsKeepsEveryRole(t *testing.T) {
	search := compile(t, `{"$or":[{},{"name":{"$contains":"gamma"}}]}`, allRoleColumns)
	roles := []searchresource.RoleKey{builtIn("admin"), builtIn("viewer")}
	assert.False(t, search.ReferencesRole())

	kept, ok := passing(t, search, "gamma-1", roles...)
	assert.True(t, ok)
	assert.Equal(t, roles, kept)
	_, ok = passing(t, search, "alpha", roles...)
	assert.False(t, ok)

	kept, ok = passing(t, compile(t, `{}`, allRoleColumns), "any")
	assert.True(t, ok)
	assert.Empty(t, kept)
}

func TestCompileMembershipSearch_ReferencesRole(t *testing.T) {
	assert.True(t, compile(t, `{"$or":[{"name":"a"},{"role":"admin"}]}`, allRoleColumns).ReferencesRole())
	assert.True(t, compile(t, `{"role":"admin"}`, allRoleColumns).ReferencesRole())
}

func TestCompileMembershipSearch_RefusesUnknownAttribute(t *testing.T) {
	for _, raw := range []string{`{"slug":"x"}`, `{"$or":[{"slug":"x"}]}`} {
		_, err := searchresource.CompileMembershipSearch(filter(t, raw), allRoleColumns)
		var domainErr *errutil.Error
		require.ErrorAs(t, err, &domainErr)
		assert.Equal(t, http.StatusBadRequest, domainErr.Status)
		assert.Equal(t, "Invalid slug provided", domainErr.Message)
	}
}

func TestRoleSortKey_LowestSlugOrBuiltInName(t *testing.T) {
	key := searchresource.RoleSortKey([]searchresource.RoleKey{builtIn("viewer"), custom("auditor", "Z"), builtIn("member")})
	require.NotNil(t, key)
	assert.Equal(t, "auditor", *key)
	assert.Nil(t, searchresource.RoleSortKey(nil))
}

type keyedRow struct {
	id  string
	key *string
}

func TestSortByKey_CodePointOrderNullsLastTiesByID(t *testing.T) {
	key := func(s string) *string { return &s }
	rows := []keyedRow{{"3", key("b")}, {"1", nil}, {"4", key("B")}, {"2", key("b")}, {"5", key("_a")}, {"6", key("-a")}}
	ids := func(descending bool) []string {
		sorted := searchresource.SortByKey(rows, func(r keyedRow) string { return r.id }, func(r keyedRow) *string { return r.key }, descending)
		out := make([]string, len(sorted))
		for i, row := range sorted {
			out[i] = row.id
		}
		return out
	}
	assert.Equal(t, []string{"6", "4", "5", "2", "3", "1"}, ids(false))
	assert.Equal(t, []string{"2", "3", "5", "4", "6", "1"}, ids(true))
	assert.Equal(t, "3", rows[0].id, "the input is left in place")
}

func TestPage_OffsetLimitOrBoth(t *testing.T) {
	rows := []int{1, 2, 3, 4, 5}
	assert.Equal(t, rows, searchresource.Page(rows, 0, 0))
	assert.Equal(t, []int{4, 5}, searchresource.Page(rows, 0, 3))
	assert.Equal(t, []int{1, 2}, searchresource.Page(rows, 2, 0))
	assert.Equal(t, []int{5}, searchresource.Page(rows, 2, 4))
	assert.Empty(t, searchresource.Page(rows, 2, 9))
}
