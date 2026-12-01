// Package incidentio fakes the parts of incident.io's REST API that Infisical calls.
package incidentio

import (
	"net/http"
	"sync"
	"time"
)

// Organization is one incident.io organization as one API key sees it, addressed by the
// key a test invented.
type Organization struct {
	Schedules []Schedule `json:"schedules"`
	Shifts    []Shift    `json:"shifts"`

	mu  sync.Mutex
	mux *http.ServeMux
}

// Schedule is an on-call schedule, listed in the order it was seeded.
type Schedule struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// Shift puts the user with an email on call in a schedule from StartAt until EndAt.
type Shift struct {
	ScheduleID string    `json:"scheduleId"`
	UserEmail  string    `json:"userEmail"`
	StartAt    time.Time `json:"startAt"`
	EndAt      time.Time `json:"endAt"`
}
