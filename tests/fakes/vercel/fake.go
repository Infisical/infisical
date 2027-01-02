package vercel

import (
	"cmp"
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/Infisical/infisical/tests/infra/fakenet"
)

// Service answers for api.vercel.com, the base URL Infisical hardcodes.
var Service = service{}

type service struct{}

func (service) Host() string { return "api.vercel.com" }

// Scope is the API token. Two tenants writing to the same project id at the same time
// are told apart by what they authenticate with.
func (service) Scope(r *http.Request) (string, bool) {
	return strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
}

func (service) New(events fakenet.Emitter) fakenet.Fake {
	a := &Account{Username: "harness", Projects: map[string]*Project{}, events: events}
	a.mux = a.routes()
	return a
}

func (a *Account) ServeHTTP(w http.ResponseWriter, r *http.Request) { a.mux.ServeHTTP(w, r) }

func (a *Account) routes() *http.ServeMux {
	mux := http.NewServeMux()

	mux.HandleFunc("GET /v10/projects", a.listProjects)
	mux.HandleFunc("GET /v2/user", a.user)
	mux.HandleFunc("GET /v1/env", listSharedEnvs)

	// The project routes a project-scope secret sync uses. Vercel versions each route on
	// its own, which is why create is v10, deleting by id is v9, and deleting many is v1.
	mux.HandleFunc("GET /v9/projects/{project}/env", a.list)
	mux.HandleFunc("GET /v9/projects/{project}/env/{id}", a.get)
	mux.HandleFunc("POST /v10/projects/{project}/env", a.create)
	mux.HandleFunc("PATCH /v9/projects/{project}/env/{id}", a.update)
	mux.HandleFunc("DELETE /v9/projects/{project}/env/{id}", a.remove)
	mux.HandleFunc("DELETE /v1/projects/{project}/env", a.removeMany)

	return mux
}

// keyPattern is Vercel's rule for an environment variable name: letters, digits, and
// underscores, not starting with a digit.
var keyPattern = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

// The error Vercel answers a create with when the name breaks keyPattern. The backend
// treats this code as one that can never succeed, so it must not retry the sync.
const (
	invalidKeyCode    = "env_key_invalid_characters"
	invalidKeyMessage = "The name of your Environment Variable contains invalid characters. Only letters, digits, and underscores are allowed. Furthermore, the name should not start with a digit."
)

func (a *Account) user(w http.ResponseWriter, _ *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	writeJSON(w, http.StatusOK, map[string]any{
		"user": map[string]any{"id": "user_harness", "username": a.Username, "email": a.Username + "@vercel.test"},
	})
}

func (a *Account) listProjects(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	ids := slices.Sorted(maps.Keys(a.Projects))
	if limit, err := strconv.Atoi(r.URL.Query().Get("limit")); err == nil && limit > 0 && limit < len(ids) {
		ids = ids[:limit]
	}
	projects := make([]map[string]string, 0, len(ids))
	for _, id := range ids {
		projects = append(projects, map[string]string{"id": id, "name": strings.TrimPrefix(id, "prj_"), "accountId": "team_harness"})
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"projects":   projects,
		"pagination": map[string]any{"count": len(projects), "next": nil, "prev": nil},
	})
}

func listSharedEnvs(w http.ResponseWriter, r *http.Request) {
	if r.URL.Query().Get("teamId") != "team_harness" {
		writeErr(w, http.StatusNotFound, "not_found", "Team not found")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"data":       []any{},
		"pagination": map[string]any{"count": 0, "next": nil, "prev": nil},
	})
}

// list answers the way Vercel does: an encrypted variable's value is ciphertext here,
// which is why the product reads each one again by id to get the plaintext, and a
// sensitive one has no value at all.
func (a *Account) list(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	p := a.project(r.PathValue("project"))

	out := make([]map[string]any, 0, len(p.Envs))
	for _, e := range p.Envs {
		out = append(out, envJSON(e, listedValue(e)))
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"envs":       out,
		"pagination": map[string]any{"count": len(out), "next": nil, "prev": nil},
	})
}

func (a *Account) get(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	e, _, ok := a.find(r)
	if !ok {
		writeErr(w, http.StatusNotFound, "not_found", "Environment Variable not found")
		return
	}
	value := e.Value
	if e.Type == "sensitive" {
		value = ""
	}
	writeJSON(w, http.StatusOK, envJSON(*e, value))
}

type envBody struct {
	Key                  *string  `json:"key"`
	Value                *string  `json:"value"`
	Type                 string   `json:"type"`
	Target               []string `json:"target"`
	CustomEnvironmentIDs []string `json:"customEnvironmentIds"`
	GitBranch            string   `json:"gitBranch"`
}

// envErr is a refusal of one variable, in the shape Vercel uses both for a single create
// and for an item of a batch.
type envErr struct {
	status  int
	code    string
	message string
}

// create takes one variable or an array of them, as Vercel does. A batch accepts what it
// can and lists the rest under failed; only when nothing was accepted does it answer 400.
// With upsert=true a variable whose key, branch, and environment match an existing record
// is written into it instead of refused.
func (a *Account) create(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	projectID := r.PathValue("project")
	upsert := r.URL.Query().Get("upsert") == "true"

	var raw json.RawMessage
	if err := json.NewDecoder(r.Body).Decode(&raw); err != nil {
		writeErr(w, http.StatusBadRequest, "bad_request", "Invalid request body.")
		return
	}

	if len(raw) == 0 || raw[0] != '[' {
		var body envBody
		if err := json.Unmarshal(raw, &body); err != nil {
			writeErr(w, http.StatusBadRequest, "bad_request", "Invalid request: `key` and `value` are required.")
			return
		}
		e, refusal := a.write(projectID, body, upsert)
		if refusal != nil {
			writeErr(w, refusal.status, refusal.code, refusal.message)
			return
		}
		writeJSON(w, http.StatusCreated, map[string]any{"created": envJSON(e, listedValue(e)), "failed": []any{}})
		return
	}

	var items []envBody
	if err := json.Unmarshal(raw, &items); err != nil {
		writeErr(w, http.StatusBadRequest, "bad_request", "Invalid request body.")
		return
	}
	created, failed := []map[string]any{}, []map[string]any{}
	for _, item := range items {
		e, refusal := a.write(projectID, item, upsert)
		if refusal != nil {
			key := ""
			if item.Key != nil {
				key = *item.Key
			}
			failed = append(failed, map[string]any{"error": map[string]string{
				"code": refusal.code, "message": refusal.message, "envVarKey": key,
			}})
			continue
		}
		created = append(created, envJSON(e, listedValue(e)))
	}
	if len(created) == 0 && len(failed) > 0 {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": failed[0]["error"], "failed": failed})
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"created": created, "failed": failed})
}

// write applies one variable. An upsert behaves as Vercel's does: a record covering exactly
// the variable's environment is updated in place, and a record covering it alongside other
// environments keeps those with its old value while the variable gets a record of its own.
func (a *Account) write(projectID string, body envBody, upsert bool) (Env, *envErr) {
	if body.Key == nil || body.Value == nil {
		return Env{}, &envErr{http.StatusBadRequest, "bad_request", "Invalid request: `key` and `value` are required."}
	}
	if !keyPattern.MatchString(*body.Key) {
		return Env{}, &envErr{http.StatusBadRequest, invalidKeyCode, invalidKeyMessage}
	}

	p := a.project(projectID)
	now := time.Now().UnixMilli()
	for i := range p.Envs {
		e := &p.Envs[i]
		if e.Key != *body.Key || e.GitBranch != body.GitBranch ||
			(!overlaps(e.Target, body.Target) && !overlaps(e.CustomEnvironmentIDs, body.CustomEnvironmentIDs)) {
			continue
		}
		if !upsert {
			return Env{}, &envErr{http.StatusBadRequest, "ENV_CONFLICT",
				fmt.Sprintf("A variable with the name `%s` already exists for the given target and branch.", *body.Key)}
		}
		// Vercel's upsert never writes into a record another integration owns.
		if e.ConfigurationID != "" {
			return Env{}, &envErr{http.StatusBadRequest, "ENV_CONFLICT",
				fmt.Sprintf("A variable with the name `%s` already exists for the target %s on branch %s",
					*body.Key, strings.Join(body.Target, ","), cmp.Or(body.GitBranch, "undefined"))}
		}
		if sameSet(e.Target, body.Target) && sameSet(e.CustomEnvironmentIDs, body.CustomEnvironmentIDs) {
			e.Value, e.Type, e.UpdatedAt = *body.Value, body.Type, now
			a.events.Publish(EnvUpdated{EnvDetail{ProjectID: projectID, EnvID: e.ID, Key: e.Key}})
			return *e, nil
		}
		e.Target = without(e.Target, body.Target)
		e.CustomEnvironmentIDs = without(e.CustomEnvironmentIDs, body.CustomEnvironmentIDs)
		e.UpdatedAt = now
		a.events.Publish(EnvUpdated{EnvDetail{ProjectID: projectID, EnvID: e.ID, Key: e.Key}})
	}

	a.nextID++
	e := Env{
		ID:                   fmt.Sprintf("env_%d", a.nextID),
		Key:                  *body.Key,
		Value:                *body.Value,
		Type:                 body.Type,
		Target:               body.Target,
		CustomEnvironmentIDs: body.CustomEnvironmentIDs,
		GitBranch:            body.GitBranch,
		CreatedAt:            now,
		UpdatedAt:            now,
	}
	p.Envs = append(p.Envs, e)
	a.events.Publish(EnvCreated{EnvDetail{ProjectID: projectID, EnvID: e.ID, Key: e.Key}})
	return e, nil
}

func (a *Account) update(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	e, projectID, ok := a.find(r)
	if !ok {
		writeErr(w, http.StatusNotFound, "not_found", "Environment Variable not found")
		return
	}

	var body envBody
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, "bad_request", "Invalid request body.")
		return
	}
	if body.Key != nil {
		if !keyPattern.MatchString(*body.Key) {
			writeErr(w, http.StatusBadRequest, invalidKeyCode, invalidKeyMessage)
			return
		}
		e.Key = *body.Key
	}
	if body.Value != nil {
		e.Value = *body.Value
	}
	if body.Type != "" {
		e.Type = body.Type
	}
	if body.Target != nil {
		e.Target = body.Target
	}
	if body.CustomEnvironmentIDs != nil {
		e.CustomEnvironmentIDs = body.CustomEnvironmentIDs
	}
	if body.GitBranch != "" {
		e.GitBranch = body.GitBranch
	}
	e.UpdatedAt = time.Now().UnixMilli()
	a.events.Publish(EnvUpdated{EnvDetail{ProjectID: projectID, EnvID: e.ID, Key: e.Key}})
	writeJSON(w, http.StatusOK, envJSON(*e, listedValue(*e)))
}

func (a *Account) remove(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	e, projectID, ok := a.find(r)
	if !ok {
		writeErr(w, http.StatusNotFound, "not_found", "Environment Variable not found")
		return
	}
	removed := *e
	p := a.project(projectID)
	p.Envs = slices.DeleteFunc(p.Envs, func(x Env) bool { return x.ID == removed.ID })
	a.events.Publish(EnvDeleted{EnvDetail{ProjectID: projectID, EnvID: removed.ID, Key: removed.Key}})
	writeJSON(w, http.StatusOK, envJSON(removed, listedValue(removed)))
}

// removeMany deletes by id in one call. Like Vercel, it skips ids that no longer exist and
// answers 404 only when none of them did.
func (a *Account) removeMany(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	projectID := r.PathValue("project")

	var body struct {
		IDs []string `json:"ids"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil || len(body.IDs) == 0 {
		writeErr(w, http.StatusBadRequest, "bad_request", "Invalid request: `ids` should NOT have fewer than 1 items.")
		return
	}

	p := a.project(projectID)
	removed := []Env{}
	p.Envs = slices.DeleteFunc(p.Envs, func(e Env) bool {
		if !slices.Contains(body.IDs, e.ID) {
			return false
		}
		removed = append(removed, e)
		return true
	})
	if len(removed) == 0 {
		writeErr(w, http.StatusNotFound, "not_found", "No matching environment variables found.")
		return
	}

	ids := make([]string, 0, len(removed))
	for _, e := range removed {
		ids = append(ids, e.ID)
		a.events.Publish(EnvDeleted{EnvDetail{ProjectID: projectID, EnvID: e.ID, Key: e.Key}})
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": len(ids), "ids": ids})
}

// Snapshot marshals under the lock, so a concurrent request cannot mutate a project
// mid-encode.
func (a *Account) Snapshot() ([]byte, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	return json.Marshal(struct {
		Username string              `json:"username"`
		Projects map[string]*Project `json:"projects"`
	}{a.Username, a.Projects})
}

// Seed merges a partial account in, so a test names only what it cares about.
func (a *Account) Seed(raw []byte) error {
	var in Account
	if err := json.Unmarshal(raw, &in); err != nil {
		return err
	}

	a.mu.Lock()
	defer a.mu.Unlock()
	if in.Username != "" {
		a.Username = in.Username
	}
	for projectID, p := range in.Projects {
		dst := a.project(projectID)
		for _, e := range p.Envs {
			if e.ID == "" {
				a.nextID++
				e.ID = fmt.Sprintf("env_%d", a.nextID)
			}
			if e.Type == "" {
				e.Type = "encrypted"
			}
			dst.Envs = append(dst.Envs, e)
		}
	}
	return nil
}

// project returns a project's variables, creating the project on first touch. The
// sync addresses a project by id, and the fake has no other way to learn it exists.
func (a *Account) project(id string) *Project {
	if p, ok := a.Projects[id]; ok {
		return p
	}
	p := &Project{Envs: []Env{}}
	a.Projects[id] = p
	return p
}

func (a *Account) find(r *http.Request) (*Env, string, bool) {
	projectID, id := r.PathValue("project"), r.PathValue("id")
	p := a.project(projectID)
	for i := range p.Envs {
		if p.Envs[i].ID == id {
			return &p.Envs[i], projectID, true
		}
	}
	return nil, projectID, false
}

// listedValue is what Vercel shows for a value outside a decrypting read.
func listedValue(e Env) string {
	switch e.Type {
	case "sensitive":
		return ""
	case "encrypted":
		return "encrypted:" + e.ID
	default:
		return e.Value
	}
}

func envJSON(e Env, value string) map[string]any {
	out := map[string]any{
		"id":                   e.ID,
		"key":                  e.Key,
		"value":                value,
		"type":                 e.Type,
		"target":               nonNil(e.Target),
		"customEnvironmentIds": nonNil(e.CustomEnvironmentIDs),
		"createdAt":            e.CreatedAt,
		"updatedAt":            e.UpdatedAt,
	}
	if e.GitBranch != "" {
		out["gitBranch"] = e.GitBranch
	}
	if e.ConfigurationID != "" {
		out["configurationId"] = e.ConfigurationID
	}
	return out
}

func overlaps(a, b []string) bool {
	return slices.ContainsFunc(a, func(x string) bool { return slices.Contains(b, x) })
}

func sameSet(a, b []string) bool {
	return len(a) == len(b) && !slices.ContainsFunc(a, func(x string) bool { return !slices.Contains(b, x) })
}

func without(s, remove []string) []string {
	return slices.DeleteFunc(slices.Clone(s), func(x string) bool { return slices.Contains(remove, x) })
}

func nonNil(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

// writeErr answers in Vercel's error shape, which the product reads the code and
// message from.
func writeErr(w http.ResponseWriter, status int, code, msg string) {
	writeJSON(w, status, map[string]any{"error": map[string]string{"code": code, "message": msg}})
}
