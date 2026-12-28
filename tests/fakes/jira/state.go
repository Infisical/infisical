// Package jira fakes the parts of a Jira Cloud site's REST API that Infisical calls.
package jira

import (
	"net/http"
	"sync"
)

// Site is one Jira Cloud site as one API token's user sees it, addressed by the token a
// test invented.
type Site struct {
	Myself User `json:"myself"`
	// Issues are keyed by issue key, upper case, the way Jira matches them.
	Issues map[string]Issue `json:"issues,omitempty"`

	mu  sync.Mutex
	mux *http.ServeMux
}

// User is a Jira Cloud account as /myself describes it.
type User struct {
	AccountID    string `json:"accountId"`
	EmailAddress string `json:"emailAddress"`
	DisplayName  string `json:"displayName"`
	Active       bool   `json:"active"`
}

// Issue is a ticket as the fields Infisical reads describe it. ID stays the same when a
// ticket moves to another project and gets a new key, as in Jira.
type Issue struct {
	ID         string   `json:"id"`
	Key        string   `json:"key"`
	Status     string   `json:"status"`
	ProjectKey string   `json:"projectKey"`
	IssueType  string   `json:"issueType"`
	Labels     []string `json:"labels"`
	// Created is when the ticket was opened, in Jira's own format (2026-03-01T09:30:00.000+0000).
	Created string `json:"created"`
}
