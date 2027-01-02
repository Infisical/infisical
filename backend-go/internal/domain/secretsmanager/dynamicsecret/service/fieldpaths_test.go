package service

import (
	"testing"

	"github.com/stretchr/testify/require"
)

func TestUpdatedFieldPaths(t *testing.T) {
	before := map[string]any{"host": "a", "port": 5432.0, "ca": nil, "name": "db", "nested": map[string]any{"x": 1.0}}
	after := map[string]any{"host": "b", "port": 5432.0, "ca": "pem", "name": "db", "nested": map[string]any{"x": 2.0, "y": nil},
		"list": []any{map[string]any{"k": "v"}}}
	require.Equal(t, []string{"ca", "host", "list", "list[0].k", "nested.x", "nested.y"}, updatedFieldPaths(before, after))
	require.Empty(t, updatedFieldPaths(before, before))
}
