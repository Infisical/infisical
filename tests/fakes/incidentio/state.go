// Package incidentio fakes the parts of incident.io's REST API that Infisical calls.
package incidentio

import (
	"net/http"
	"sync"
)

// Organization is one incident.io organization as one API key sees it, addressed by the
// key a test invented.
type Organization struct {
	Schedules []Schedule `json:"schedules"`

	mu  sync.Mutex
	mux *http.ServeMux
}

// Schedule is an on-call schedule, listed in the order it was seeded.
type Schedule struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}
