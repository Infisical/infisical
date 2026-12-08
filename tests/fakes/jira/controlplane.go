package jira

import (
	"testing"

	"github.com/Infisical/infisical/tests/infra/fakenet"
)

// ControlPlane is a test's view of one Jira Cloud site inside fakenet.
type ControlPlane struct {
	*fakenet.Scope[Site]
}

// Open returns the site an API token addresses.
func Open(tt *testing.T, adminURL, apiToken string) *ControlPlane {
	tt.Helper()
	return &ControlPlane{fakenet.Open[Site](tt, adminURL, Service.Host(), apiToken)}
}

// Issues seeds tickets, replacing any already there under the same key.
func Issues(issues ...Issue) any {
	byKey := make(map[string]Issue, len(issues))
	for _, issue := range issues {
		byKey[issue.Key] = issue
	}
	return Site{Issues: byKey}
}
