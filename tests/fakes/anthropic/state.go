// Package anthropic fakes the parts of the Anthropic API that Infisical calls.
package anthropic

import (
	"net/http"
	"sync"
)

// Workspace is what one API key can reach, addressed by the key a test invented.
type Workspace struct {
	Models []Model `json:"models"`

	mu  sync.Mutex
	mux *http.ServeMux
}

// Model is a model the key has access to, listed in the order it was seeded.
type Model struct {
	ID          string `json:"id"`
	DisplayName string `json:"displayName"`
	CreatedAt   string `json:"createdAt"`
}
