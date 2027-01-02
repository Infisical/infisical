package models_test

import (
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/resourcemetadata/models"
)

func TestNewEntry_TrimsAndBoundsKeyAndValue(t *testing.T) {
	entry, err := models.NewEntry("  team ", " platform ")
	require.NoError(t, err)
	assert.Equal(t, models.Entry{Key: "team", Value: "platform"}, entry)

	_, err = models.NewEntry("   ", "x")
	require.Error(t, err)
	_, err = models.NewEntry(strings.Repeat("k", 256), "x")
	require.Error(t, err)
	_, err = models.NewEntry("k", strings.Repeat("v", 1021))
	require.Error(t, err)
	_, err = models.NewEntry(strings.Repeat("k", 255), strings.Repeat("v", 1020))
	require.NoError(t, err)
	_, err = models.NewEntry("k", "")
	require.NoError(t, err)
}

func TestMatch_AllNeedsEveryFilter(t *testing.T) {
	team, env := models.Pair{Key: "team", Value: "platform"}, models.Pair{Key: "env", Value: "prod"}
	metadata := []models.Pair{team, {Key: "env", Value: "dev"}}

	_, ok := models.Match(models.MatchAll, []models.Pair{team, env}, metadata)
	assert.False(t, ok)

	matched, ok := models.Match(models.MatchAll, []models.Pair{team}, metadata)
	assert.True(t, ok)
	assert.Equal(t, []models.Pair{team}, matched)
}

func TestMatch_AnyReturnsOnlyMatchingPairsDeduplicated(t *testing.T) {
	team, env := models.Pair{Key: "team", Value: "platform"}, models.Pair{Key: "env", Value: "prod"}
	metadata := []models.Pair{team, team, {Key: "owner", Value: "sre"}}

	matched, ok := models.Match(models.MatchAny, []models.Pair{team, env, team}, metadata)
	assert.True(t, ok)
	assert.Equal(t, []models.Pair{team}, matched)

	_, ok = models.Match(models.MatchAny, []models.Pair{env}, metadata)
	assert.False(t, ok)
}

func TestDedupe_TreatsKeyAndValueAsOnePair(t *testing.T) {
	pairs := []models.Pair{{Key: "a", Value: "b,c"}, {Key: "a,b", Value: "c"}, {Key: "a", Value: "b,c"}}
	assert.Equal(t, pairs[:2], models.Dedupe(pairs))
}

func TestInheritMissing_KeepsOwnKeys(t *testing.T) {
	own := []models.Entry{{Key: "team", Value: "new"}}
	replaced := []models.Entry{{Key: "team", Value: "old"}, {Key: "owner", Value: "sre"}}
	assert.Equal(t, []models.Entry{{Key: "owner", Value: "sre"}}, models.InheritMissing(own, replaced))
	assert.Empty(t, models.InheritMissing(replaced, replaced))
}
