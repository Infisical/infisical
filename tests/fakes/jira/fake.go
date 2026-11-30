package jira

import (
	"encoding/json"
	"net/http"

	"github.com/Infisical/infisical/tests/infra/fakenet"
)

// Service answers as one Jira Cloud site.
//
// A site URL is always the customer's own, so the client has no default host. A real
// name under atlassian.net still reaches this fake only through fakenet's DNS and CA,
// never by pointing the connection at fakenet itself.
var Service = service{host: "harness.atlassian.net"}

type service struct{ host string }

func (s service) Host() string { return s.host }

// Scope is the API token, which basic auth carries as the password beside the
// account's email on every call.
func (service) Scope(r *http.Request) (string, bool) {
	_, token, ok := r.BasicAuth()
	return token, ok && token != ""
}

func (service) New(fakenet.Emitter) fakenet.Fake {
	s := &Site{
		Myself: User{
			AccountID:    "5b10a2844c20165700ede21g",
			EmailAddress: "harness@harness.test",
			DisplayName:  "Harness",
			Active:       true,
		},
	}
	s.mux = s.routes()
	return s
}

func (s *Site) ServeHTTP(w http.ResponseWriter, r *http.Request) { s.mux.ServeHTTP(w, r) }

func (s *Site) routes() *http.ServeMux {
	mux := http.NewServeMux()

	// Creating a Jira App Connection calls this to check the credential works, so the
	// fake answers it by existing rather than because a test registered anything.
	mux.HandleFunc("GET /rest/api/3/myself", s.myself)

	mux.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) {
		writeErrors(w, http.StatusNotFound, "Not Found")
	})
	return mux
}

func (s *Site) myself(w http.ResponseWriter, _ *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	writeJSON(w, http.StatusOK, s.Myself)
}

func (s *Site) Snapshot() ([]byte, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return json.Marshal(s)
}

// Seed replaces the account the token belongs to.
func (s *Site) Seed(raw []byte) error {
	var seed Site
	if err := json.Unmarshal(raw, &seed); err != nil {
		return err
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if seed.Myself.AccountID != "" {
		s.Myself = seed.Myself
	}
	return nil
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

// writeErrors answers in Jira's error collection shape.
func writeErrors(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]any{"errorMessages": []string{msg}, "errors": map[string]string{}})
}
