package models

import (
	"errors"
	"reflect"
	"testing"
)

func group(members ...string) map[string]any {
	refs := make([]any, len(members))
	for i, m := range members {
		refs[i] = map[string]any{"value": m}
	}
	return map[string]any{"id": "g1", "displayName": "Eng", "members": refs}
}

func memberValues(t *testing.T, resource map[string]any) []string {
	t.Helper()
	raw, ok := resource["members"]
	if !ok {
		return nil
	}
	var values []string
	for _, m := range raw.([]any) {
		values = append(values, m.(map[string]any)["value"].(string))
	}
	return values
}

func assertPatchError(t *testing.T, err error, scimType string) {
	t.Helper()
	var patchErr *PatchError
	if !errors.As(err, &patchErr) || patchErr.ScimType != scimType {
		t.Fatalf("expected a %s patch error, got %v", scimType, err)
	}
}

func TestApplyPatch(t *testing.T) {
	cases := []struct {
		name        string
		resource    map[string]any
		ops         []PatchOperation
		wantName    string
		wantMembers []string
	}{
		{"add members appends new ones only", group("a"),
			[]PatchOperation{{Op: "Add", Path: "members", Value: []any{map[string]any{"value": "a"}, map[string]any{"value": "b"}}, HasValue: true}},
			"Eng", []string{"a", "b"}},
		{"remove by filter", group("a", "b"),
			[]PatchOperation{{Op: "remove", Path: `members[value eq "a"]`}},
			"Eng", []string{"b"}},
		{"removing the last member drops the attribute", group("a"),
			[]PatchOperation{{Op: "remove", Path: `members[value eq "a"]`}},
			"Eng", nil},
		{"remove by value", group("a", "b"),
			[]PatchOperation{{Op: "remove", Path: "members", Value: []any{map[string]any{"value": "b"}}, HasValue: true}},
			"Eng", []string{"a"}},
		{"remove the whole attribute", group("a", "b"),
			[]PatchOperation{{Op: "remove", Path: "members"}},
			"Eng", nil},
		{"replace without a path merges the value", group("a"),
			[]PatchOperation{{Op: "replace", Value: map[string]any{"displayName": "Ops"}, HasValue: true}},
			"Ops", []string{"a"}},
		{"replace with the core schema prefix", group("a"),
			[]PatchOperation{{Op: "replace", Path: "urn:ietf:params:scim:schemas:core:2.0:Group:displayName", Value: "Ops", HasValue: true}},
			"Ops", []string{"a"}},
		{"replace members replaces the list", group("a", "b"),
			[]PatchOperation{{Op: "replace", Path: "members", Value: []any{map[string]any{"value": "c"}}, HasValue: true}},
			"Eng", []string{"c"}},
		{"add through a filter that matches nothing creates the entry", group("a"),
			[]PatchOperation{{Op: "add", Path: `members[value eq "b"].display`, Value: "Bee", HasValue: true}},
			"Eng", []string{"a", "b"}},
		{"removing a missing path is a no-op", group("a"),
			[]PatchOperation{{Op: "remove", Path: "meta.location"}},
			"Eng", []string{"a"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if err := ApplyPatch(tc.resource, tc.ops); err != nil {
				t.Fatalf("ApplyPatch: %v", err)
			}
			if tc.resource["displayName"] != tc.wantName {
				t.Fatalf("displayName = %v, want %s", tc.resource["displayName"], tc.wantName)
			}
			if got := memberValues(t, tc.resource); !reflect.DeepEqual(got, tc.wantMembers) {
				t.Fatalf("members = %v, want %v", got, tc.wantMembers)
			}
		})
	}
}

func TestApplyPatchRefusals(t *testing.T) {
	cases := []struct {
		name     string
		ops      []PatchOperation
		scimType string
	}{
		{"unknown op", []PatchOperation{{Op: "move", Path: "members", Value: 1, HasValue: true}}, "invalidSyntax"},
		{"remove without a path", []PatchOperation{{Op: "remove"}}, "noTarget"},
		{"add without a value", []PatchOperation{{Op: "add", Path: "displayName"}}, "invalidSyntax"},
		{"replace through a filter that matches nothing", []PatchOperation{{Op: "replace", Path: `members[value ne "a"].display`, Value: "x", HasValue: true}}, "noTarget"},
		{"forbidden key", []PatchOperation{{Op: "add", Path: "__proto__.x", Value: 1, HasValue: true}}, "invalidSyntax"},
		{"filter on a single-valued attribute", []PatchOperation{{Op: "remove", Path: `displayName[value eq "a"]`}}, "invalidSyntax"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			assertPatchError(t, ApplyPatch(group("a"), tc.ops), tc.scimType)
		})
	}
}
