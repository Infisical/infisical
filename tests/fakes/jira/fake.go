package jira

import (
	"encoding/json"
	"net/http"
	"strings"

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
	mux.HandleFunc("GET /rest/api/3/issue/{key}", s.issue)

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

func (s *Site) issue(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	issue, ok := s.Issues[strings.ToUpper(r.PathValue("key"))]
	if !ok {
		writeErrors(w, http.StatusNotFound, "Issue does not exist or you do not have permission to see it.")
		return
	}
	labels := issue.Labels
	if labels == nil {
		labels = []string{}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"id":  issue.ID,
		"key": issue.Key,
		"fields": map[string]any{
			"status":    map[string]any{"name": issue.Status},
			"project":   map[string]any{"key": issue.ProjectKey},
			"issuetype": map[string]any{"name": issue.IssueType},
			"labels":    labels,
			"assignee":  nil,
			"created":   issue.Created,
		},
	})
}

func (s *Site) Snapshot() ([]byte, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return json.Marshal(s)
}

// Seed replaces the account the token belongs to when the seed names one, and adds or
// replaces the issues it carries.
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
	if len(seed.Issues) > 0 && s.Issues == nil {
		s.Issues = map[string]Issue{}
	}
	for _, issue := range seed.Issues {
		s.Issues[strings.ToUpper(issue.Key)] = issue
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
