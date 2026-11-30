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
