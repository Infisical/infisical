package anthropic

import (
	"encoding/json"
	"net/http"
	"strconv"

	"github.com/Infisical/infisical/tests/infra/fakenet"
)

// Service answers for api.anthropic.com, the base URL Infisical hardcodes.
var Service = service{}

type service struct{}

func (service) Host() string { return "api.anthropic.com" }

// Scope is the API key.
func (service) Scope(r *http.Request) (string, bool) {
	key := r.Header.Get("x-api-key")
	return key, key != ""
}

// DefaultModel is the model every key can use until a test seeds others, so an
// organization's AI model can be set without seeding.
var DefaultModel = Model{ID: "claude-sonnet-5-5", DisplayName: "Claude Sonnet 5.5", CreatedAt: "2026-09-01T00:00:00Z"}

func (service) New(fakenet.Emitter) fakenet.Fake {
	ws := &Workspace{Models: []Model{DefaultModel}}
	ws.mux = ws.routes()
	return ws
}

func (ws *Workspace) ServeHTTP(w http.ResponseWriter, r *http.Request) { ws.mux.ServeHTTP(w, r) }

func (ws *Workspace) routes() *http.ServeMux {
	mux := http.NewServeMux()

	// Creating an Anthropic App Connection lists models to check the key works, and
	// setting the organization's AI model lists them to check the key can use it.
	mux.HandleFunc("GET /v1/models", ws.listModels)

	mux.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) {
		writeError(w, http.StatusNotFound, "not_found_error", "Not found")
	})
	return mux
}

// listModels pages by cursor: after_id names the last model of the previous page.
func (ws *Workspace) listModels(w http.ResponseWriter, r *http.Request) {
	limit := 20
	if raw := r.URL.Query().Get("limit"); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n < 1 || n > 1000 {
			writeError(w, http.StatusBadRequest, "invalid_request_error", "limit: must be between 1 and 1000")
			return
		}
		limit = n
	}

	ws.mu.Lock()
	defer ws.mu.Unlock()

	start := 0
	if after := r.URL.Query().Get("after_id"); after != "" {
		start = -1
		for i, m := range ws.Models {
			if m.ID == after {
				start = i + 1
				break
			}
		}
		if start < 0 {
			writeError(w, http.StatusBadRequest, "invalid_request_error", "after_id: no such model")
			return
		}
	}

	end := min(start+limit, len(ws.Models))
	data := make([]map[string]any, 0, end-start)
	for _, m := range ws.Models[start:end] {
		data = append(data, map[string]any{
			"type": "model", "id": m.ID, "display_name": m.DisplayName, "created_at": m.CreatedAt,
		})
	}
	var firstID, lastID any
	if len(data) > 0 {
		firstID, lastID = data[0]["id"], data[len(data)-1]["id"]
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"data": data, "has_more": end < len(ws.Models), "first_id": firstID, "last_id": lastID,
	})
}

func (ws *Workspace) Snapshot() ([]byte, error) {
	ws.mu.Lock()
	defer ws.mu.Unlock()
	return json.Marshal(ws)
}

// Seed replaces the models the key can use.
func (ws *Workspace) Seed(raw []byte) error {
	var seed Workspace
	if err := json.Unmarshal(raw, &seed); err != nil {
		return err
	}

	ws.mu.Lock()
	defer ws.mu.Unlock()
	if seed.Models != nil {
		ws.Models = seed.Models
	}
	return nil
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

// writeError answers in Anthropic's error shape.
func writeError(w http.ResponseWriter, status int, kind, msg string) {
	writeJSON(w, status, map[string]any{
		"type":  "error",
		"error": map[string]string{"type": kind, "message": msg},
	})
}
