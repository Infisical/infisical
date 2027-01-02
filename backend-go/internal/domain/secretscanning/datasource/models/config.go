package models

import "encoding/json"

const (
	gitLabScopeGroup   = "group"
	gitLabScopeAccount = "account"
	gitLabScopeProject = "project"
)

// ResponseConfig keeps only the keys the provider's config schema declares and fills the shared default,
// as parsing the stored config through the TS response schema does.
func ResponseConfig(t Type, raw json.RawMessage) map[string]any {
	var stored map[string]any
	_ = json.Unmarshal(raw, &stored)
	out := map[string]any{"isScanMergeCommitsEnabled": true}
	keys := []string{"isScanMergeCommitsEnabled"}
	switch t {
	case TypeBitbucket:
		keys = append(keys, "workspaceSlug")
	case TypeGitLab:
		keys = append(keys, "scope")
		switch stored["scope"] {
		case gitLabScopeGroup:
			keys = append(keys, "groupId", "groupName")
		case gitLabScopeProject:
			keys = append(keys, "projectName", "projectId")
		case gitLabScopeAccount:
		}
	case TypeGitHub:
	}
	for _, k := range keys {
		if v, ok := stored[k]; ok {
			out[k] = v
		}
	}
	return out
}
