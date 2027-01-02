package service

import (
	"encoding/json"
	"fmt"
	"slices"
	"sort"
)

// updatedFieldPaths lists the dotted paths under every top-level key of after whose value differs
// from before, for the update audit event.
func updatedFieldPaths(before, after map[string]any) []string {
	paths := map[string]bool{}
	for key, value := range after {
		if jsonEqual(before[key], value) {
			continue
		}
		for _, p := range fieldPaths(value, key) {
			paths[p] = true
		}
	}
	out := make([]string, 0, len(paths))
	for p := range paths {
		out = append(out, p)
	}
	sort.Strings(out)
	return out
}

func jsonEqual(a, b any) bool {
	aj, _ := json.Marshal(a)
	bj, _ := json.Marshal(b)
	return string(aj) == string(bj)
}

func fieldPaths(value any, prefix string) []string {
	switch v := value.(type) {
	case nil:
		return nil
	case []any:
		paths := []string{prefix}
		for i, item := range v {
			if _, isObject := item.(map[string]any); isObject {
				paths = append(paths, fieldPaths(item, fmt.Sprintf("%s[%d]", prefix, i))...)
			}
			if _, isArray := item.([]any); isArray {
				paths = append(paths, fieldPaths(item, fmt.Sprintf("%s[%d]", prefix, i))...)
			}
		}
		return paths
	case map[string]any:
		if len(v) == 0 {
			return []string{prefix}
		}
		keys := make([]string, 0, len(v))
		for k := range v {
			keys = append(keys, k)
		}
		slices.Sort(keys)
		var paths []string
		for _, k := range keys {
			path := prefix + "." + k
			switch child := v[k].(type) {
			case nil:
				paths = append(paths, path)
			case map[string]any, []any:
				nested := fieldPaths(child, path)
				if len(nested) == 0 {
					nested = []string{path}
				}
				paths = append(paths, nested...)
			default:
				paths = append(paths, path)
			}
		}
		return paths
	default:
		return []string{prefix}
	}
}
