package incidentio

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/Infisical/infisical/tests/infra/fakenet"
)

// Service answers for api.incident.io, the base URL Infisical hardcodes.
var Service = service{}

type service struct{}

func (service) Host() string { return "api.incident.io" }

// Scope is the API key.
func (service) Scope(r *http.Request) (string, bool) {
	key, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	return key, ok && key != ""
}

func (service) New(fakenet.Emitter) fakenet.Fake {
	o := &Organization{Schedules: []Schedule{}, Shifts: []Shift{}}
	o.mux = o.routes()
	return o
}

func (o *Organization) ServeHTTP(w http.ResponseWriter, r *http.Request) { o.mux.ServeHTTP(w, r) }

func (o *Organization) routes() *http.ServeMux {
	mux := http.NewServeMux()

	// Creating an incident.io App Connection lists one schedule to check the key works,
	// so the fake answers it by existing rather than because a test registered anything.
	mux.HandleFunc("GET /v2/schedules", o.listSchedules)
	mux.HandleFunc("GET /v2/schedule_entries", o.listScheduleEntries)

	mux.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) {
		writeError(w, http.StatusNotFound, "not_found", "Not found")
	})
	return mux
}

// defaultPageSize is incident.io's page size when page_size is left out.
const defaultPageSize = 25

// listSchedules pages by cursor: after names the last schedule of the previous page, and
// pagination_meta.after is set only while more schedules follow.
func (o *Organization) listSchedules(w http.ResponseWriter, r *http.Request) {
	pageSize := defaultPageSize
	if raw := r.URL.Query().Get("page_size"); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n < 1 || n > 250 {
			writeError(w, http.StatusUnprocessableEntity, "invalid_value", "page_size must be between 1 and 250")
			return
		}
		pageSize = n
	}

	o.mu.Lock()
	defer o.mu.Unlock()

	start := 0
	if after := r.URL.Query().Get("after"); after != "" {
		start = -1
		for i, s := range o.Schedules {
			if s.ID == after {
				start = i + 1
				break
			}
		}
		if start < 0 {
			writeError(w, http.StatusUnprocessableEntity, "invalid_value", "after does not name a schedule")
			return
		}
	}

	end := min(start+pageSize, len(o.Schedules))
	meta := map[string]any{"page_size": pageSize}
	if end < len(o.Schedules) {
		meta["after"] = o.Schedules[end-1].ID
	}
	writeJSON(w, http.StatusOK, map[string]any{"schedules": o.Schedules[start:end], "pagination_meta": meta})
}

// listScheduleEntries answers the final entries, overrides already merged in, of one
// schedule that overlap the window. incident.io requires all three parameters.
func (o *Organization) listScheduleEntries(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	scheduleID := q.Get("schedule_id")
	start, startErr := time.Parse(time.RFC3339, q.Get("entry_window_start"))
	end, endErr := time.Parse(time.RFC3339, q.Get("entry_window_end"))
	if scheduleID == "" || startErr != nil || endErr != nil {
		writeError(w, http.StatusUnprocessableEntity, "invalid_value",
			"schedule_id, entry_window_start and entry_window_end are required")
		return
	}

	o.mu.Lock()
	defer o.mu.Unlock()

	final := []map[string]any{}
	for i, s := range o.Shifts {
		if s.ScheduleID != scheduleID || !s.StartAt.Before(end) || !start.Before(s.EndAt) {
			continue
		}
		final = append(final, map[string]any{
			"entry_id": fmt.Sprintf("entry-%d", i+1),
			"start_at": s.StartAt.UTC().Format(time.RFC3339),
			"end_at":   s.EndAt.UTC().Format(time.RFC3339),
			"user":     map[string]any{"id": "user-" + s.UserEmail, "email": s.UserEmail, "role": "responder"},
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"schedule_entries": map[string]any{"final": final, "scheduled": []any{}, "overrides": []any{}},
		"pagination_meta":  map[string]any{},
	})
}

func (o *Organization) Snapshot() ([]byte, error) {
	o.mu.Lock()
	defer o.mu.Unlock()
	return json.Marshal(o)
}

// Seed appends schedules.
func (o *Organization) Seed(raw []byte) error {
	var seed Organization
	if err := json.Unmarshal(raw, &seed); err != nil {
		return err
	}

	o.mu.Lock()
	defer o.mu.Unlock()
	o.Schedules = append(o.Schedules, seed.Schedules...)
	o.Shifts = append(o.Shifts, seed.Shifts...)
	return nil
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

// writeError answers in incident.io's error shape.
func writeError(w http.ResponseWriter, status int, code, msg string) {
	writeJSON(w, status, map[string]any{
		"type":   "validation_error",
		"status": status,
		"errors": []map[string]string{{"code": code, "message": msg}},
	})
}
