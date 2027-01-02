package searchresource_test

import (
	"encoding/json"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/platform/searchresource"
)

func condition(t *testing.T, raw string) searchresource.Condition {
	t.Helper()
	var c searchresource.Condition
	require.NoError(t, json.Unmarshal([]byte(raw), &c))
	return c
}

func values(v ...any) []*string {
	out := make([]*string, len(v))
	for i, value := range v {
		if s, ok := value.(string); ok {
			out[i] = &s
		}
	}
	return out
}

func matches(t *testing.T, vals []*string, raw string) bool {
	t.Helper()
	ok, err := condition(t, raw).Matches(vals)
	require.NoError(t, err)
	return ok
}

func TestMatches_NullColumnNeverMatches(t *testing.T) {
	vals := values(nil)
	assert.False(t, matches(t, vals, `"admin"`))
	assert.False(t, matches(t, vals, `{"$neq":"admin"}`))
	assert.False(t, matches(t, vals, `{"$in":["admin"]}`))
	assert.False(t, matches(t, vals, `{"$contains":"a"}`))
}

func TestMatches_AnyColumnMayMatch(t *testing.T) {
	vals := values("custom", "deployer", nil)
	assert.True(t, matches(t, vals, `{"$eq":"deployer"}`))
	assert.True(t, matches(t, vals, `{"$neq":"custom"}`))
	assert.True(t, matches(t, vals, `{"$in":["viewer","custom"]}`))
	assert.False(t, matches(t, vals, `{"$in":["viewer"]}`))
	assert.True(t, matches(t, values("42"), `42`))
}

func TestMatches_EveryOperatorMustHold(t *testing.T) {
	vals := values("release-bot")
	assert.False(t, matches(t, vals, `{"$contains":"release","$neq":"release-bot"}`))
	assert.True(t, matches(t, vals, `{"$contains":"release","$neq":"other"}`))
}

func TestMatches_ContainsIgnoresCaseAndTakesWildcardsLiterally(t *testing.T) {
	vals := values("Deploy_Bot")
	assert.True(t, matches(t, vals, `{"$contains":"DEPLOY_"}`))
	assert.False(t, matches(t, vals, `{"$contains":"deploy%"}`))
	assert.False(t, matches(t, values("deployXbot"), `{"$contains":"deploy_bot"}`))
}

func TestMatches_RefusesOperandOfTheWrongType(t *testing.T) {
	_, err := condition(t, `{"$in":"a"}`).Matches(values("a"))
	require.EqualError(t, err, "Invalid value type for $in operator")
	_, err = condition(t, `{"$contains":["a"]}`).Matches(values("a"))
	require.EqualError(t, err, "Invalid value type for $contains operator")
}

func columns(attribute string) []string {
	switch attribute {
	case "name":
		return []string{`u."firstName"`, `u."lastName"`}
	case "role":
		return []string{`m.role`}
	}
	return nil
}

func filter(t *testing.T, raw string) searchresource.Filter {
	t.Helper()
	var f searchresource.Filter
	require.NoError(t, json.Unmarshal([]byte(raw), &f))
	return f
}

func TestFilterSQL_AndsAttributesAndOrsColumnsAndAlternatives(t *testing.T) {
	args := pgx.NamedArgs{}
	sql, err := filter(t, `{"role":"admin","name":{"$contains":"a_b","$neq":"x"},"$or":[{"role":{"$in":["a","b"]}},{"role":"c","name":"d"}]}`).SQL(columns, args)
	require.NoError(t, err)
	assert.Equal(t, `m.role = @search0`+
		` AND (u."firstName" ILIKE @search1 OR u."lastName" ILIKE @search1)`+
		` AND (u."firstName" <> @search2 OR u."lastName" <> @search2)`+
		` AND ((m.role::text = ANY(@search3::text[])) OR (m.role = @search4 AND (u."firstName" = @search5 OR u."lastName" = @search5)))`, sql)
	assert.Equal(t, pgx.NamedArgs{
		"search0": "admin", "search1": `%a\_b%`, "search2": "x", "search3": []string{"a", "b"}, "search4": "c", "search5": "d",
	}, args)
}

func TestFilterSQL_EmptyUnknownAttributeAndWrongOperand(t *testing.T) {
	sql, err := filter(t, `{}`).SQL(columns, pgx.NamedArgs{})
	require.NoError(t, err)
	assert.Equal(t, "TRUE", sql)

	_, err = filter(t, `{"email":"a"}`).SQL(columns, pgx.NamedArgs{})
	require.EqualError(t, err, "DB field not found for email")

	_, err = filter(t, `{"role":{"$eq":["a"]}}`).SQL(columns, pgx.NamedArgs{})
	require.EqualError(t, err, "Invalid value type for $eq operator")
}

func TestFilter_RefusesMoreThanFiveAlternatives(t *testing.T) {
	var f searchresource.Filter
	err := json.Unmarshal([]byte(`{"$or":[{},{},{},{},{},{}]}`), &f)
	require.Error(t, err)
}
