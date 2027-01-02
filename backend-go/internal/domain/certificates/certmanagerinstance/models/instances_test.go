package models_test

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/certificates/certmanagerinstance/models"
)

func ptr(s string) *string { return &s }

func TestInstances(t *testing.T) {
	projects := []models.Project{{ID: "b", Name: "beta"}, {ID: "a", Name: "Alpha"}, {ID: "c", Name: "alpha 2"}}

	t.Run("sorts by name ignoring case", func(t *testing.T) {
		got := models.NewInstances(projects, models.Org{}).Projects()
		require.Equal(t, []string{"a", "c", "b"}, []string{got[0].ID, got[1].ID, got[2].ID})
	})
	t.Run("default wins", func(t *testing.T) {
		i := models.NewInstances(projects, models.Org{DefaultProjectID: ptr("b")})
		require.Equal(t, "b", *i.ActiveProjectID())
		require.True(t, i.IsMultiInstance())
		require.True(t, i.IsActive("b"))
		require.False(t, i.IsActive("a"))
	})
	t.Run("only project is active without a default", func(t *testing.T) {
		i := models.NewInstances(projects[:1], models.Org{})
		require.Equal(t, "b", *i.ActiveProjectID())
		require.False(t, i.IsMultiInstance())
		require.False(t, i.IsActive("b"))
	})
	t.Run("several projects without a default have none active", func(t *testing.T) {
		require.Nil(t, models.NewInstances(projects, models.Org{}).ActiveProjectID())
	})
	t.Run("find", func(t *testing.T) {
		i := models.NewInstances(projects, models.Org{})
		p, ok := i.Find("c")
		require.True(t, ok)
		require.Equal(t, "alpha 2", p.Name)
		_, ok = i.Find("x")
		require.False(t, ok)
	})
}
