package buildkite

import (
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/Infisical/infisical/tests/infra/fakenet"
)

// Service answers for api.buildkite.com, the base URL Infisical hardcodes.
var Service = service{}

type service struct{}

func (service) Host() string { return "api.buildkite.com" }

// Scope is the API access token.
func (service) Scope(r *http.Request) (string, bool) {
	return strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
}

// New starts with the scopes a sync needs, so a connection works unless a test takes
// one away.
func (service) New(events fakenet.Emitter) fakenet.Fake {
	a := &Account{
		Scopes:        []string{"read_organizations", "read_clusters", "read_pipelines", "read_secrets_details", "write_secrets"},
		Organizations: map[string]*Organization{},
		events:        events,
	}
	a.mux = a.routes()
	return a
}

func (a *Account) ServeHTTP(w http.ResponseWriter, r *http.Request) { a.mux.ServeHTTP(w, r) }

func (a *Account) routes() *http.ServeMux {
	mux := http.NewServeMux()

	// Creating a Buildkite app connection calls this to check the token's scopes.
	mux.HandleFunc("GET /v2/access-token", a.accessToken)

	mux.HandleFunc("GET /v2/organizations", a.listOrganizations)
	mux.HandleFunc("GET /v2/organizations/{org}/clusters", a.listClusters)

	mux.HandleFunc("GET /v2/organizations/{org}/clusters/{cluster}/secrets", a.listSecrets)
	mux.HandleFunc("POST /v2/organizations/{org}/clusters/{cluster}/secrets", a.createSecret)
	mux.HandleFunc("PUT /v2/organizations/{org}/clusters/{cluster}/secrets/{id}", a.updateSecret)
	mux.HandleFunc("PUT /v2/organizations/{org}/clusters/{cluster}/secrets/{id}/value", a.updateSecretValue)
	mux.HandleFunc("DELETE /v2/organizations/{org}/clusters/{cluster}/secrets/{id}", a.deleteSecret)

	return mux
}

var (
	keyPattern       = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_]*$`)
	reservedKeyStart = regexp.MustCompile(`(?i)^(buildkite|bk)`)
)

// Buildkite accepts values below this many bytes and answers anything larger with a 500,
// though its docs say 8 KB.
const maxValueBytes = 32768

func (a *Account) accessToken(w http.ResponseWriter, _ *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	writeJSON(w, http.StatusOK, map[string]any{"uuid": "token-harness", "scopes": nonNil(a.Scopes)})
}

func (a *Account) listOrganizations(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	slugs := sortedKeys(a.Organizations)
	out := make([]map[string]any, 0, len(slugs))
	for _, slug := range slugs {
		out = append(out, map[string]any{"slug": slug, "name": a.Organizations[slug].Name})
	}
	writePage(w, r, out)
}

func (a *Account) listClusters(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	org, ok := a.Organizations[r.PathValue("org")]
	if !ok {
		writeErr(w, http.StatusNotFound, "No organization found")
		return
	}
	ids := sortedKeys(org.Clusters)
	out := make([]map[string]any, 0, len(ids))
	for _, id := range ids {
		out = append(out, map[string]any{"id": id, "name": org.Clusters[id].Name})
	}
	writePage(w, r, out)
}

func (a *Account) listSecrets(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	c, ok := a.cluster(w, r)
	if !ok {
		return
	}
	out := make([]map[string]any, 0, len(c.Secrets))
	for _, s := range c.Secrets {
		out = append(out, secretJSON(s))
	}
	writePage(w, r, out)
}

func (a *Account) createSecret(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	c, ok := a.cluster(w, r)
	if !ok {
		return
	}

	var body struct {
		Key         string `json:"key"`
		Value       string `json:"value"`
		Description string `json:"description"`
		Policy      string `json:"policy"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, "Invalid request body")
		return
	}

	switch {
	case !keyPattern.MatchString(body.Key) || len(body.Key) > 255:
		writeErr(w, http.StatusUnprocessableEntity, "Validation failed: Key must start with a letter, and only contain letters, numbers, and underscores")
		return
	case reservedKeyStart.MatchString(body.Key):
		writeErr(w, http.StatusUnprocessableEntity, "Validation failed: Key cannot start with 'buildkite' or 'bk' (case insensitive)")
		return
	case slices.ContainsFunc(c.Secrets, func(s Secret) bool { return strings.EqualFold(s.Key, body.Key) }):
		writeErr(w, http.StatusUnprocessableEntity, "Validation failed: Key already_exists")
		return
	case body.Value == "" || len(body.Value) >= maxValueBytes:
		writeErr(w, http.StatusInternalServerError, "Internal Server Error")
		return
	}

	a.nextID++
	s := Secret{ID: fmt.Sprintf("secret-%d", a.nextID), Key: body.Key, Value: body.Value, Description: body.Description, Policy: body.Policy}
	c.Secrets = append(c.Secrets, s)
	a.events.Publish(SecretCreated{a.detail(r, s)})
	writeJSON(w, http.StatusCreated, secretJSON(s))
}

// updateSecret changes a secret's description and access policy. Buildkite refuses a key
// or a value on this endpoint.
func (a *Account) updateSecret(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	s, ok := a.secret(w, r)
	if !ok {
		return
	}

	var body struct {
		Key         *string `json:"key"`
		Value       *string `json:"value"`
		Description *string `json:"description"`
		Policy      *string `json:"policy"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, "Invalid request body")
		return
	}

	switch {
	case body.Key != nil:
		writeErr(w, http.StatusUnprocessableEntity, "The key parameter cannot be updated.")
		return
	case body.Value != nil:
		writeErr(w, http.StatusUnprocessableEntity, "The value parameter cannot be updated on this endpoint.")
		return
	}
	if body.Description != nil {
		s.Description = *body.Description
	}
	if body.Policy != nil {
		s.Policy = *body.Policy
	}
	writeJSON(w, http.StatusOK, secretJSON(*s))
}

func (a *Account) updateSecretValue(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	s, ok := a.secret(w, r)
	if !ok {
		return
	}

	var body struct {
		Value string `json:"value"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, "Invalid request body")
		return
	}
	if len(body.Value) >= maxValueBytes {
		writeErr(w, http.StatusInternalServerError, "Internal Server Error")
		return
	}

	s.Value = body.Value
	a.events.Publish(SecretValueUpdated{a.detail(r, *s)})
	writeJSON(w, http.StatusOK, secretJSON(*s))
}

func (a *Account) deleteSecret(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	s, ok := a.secret(w, r)
	if !ok {
		return
	}
	removed := *s
	c := a.Organizations[r.PathValue("org")].Clusters[r.PathValue("cluster")]
	c.Secrets = slices.DeleteFunc(c.Secrets, func(x Secret) bool { return x.ID == removed.ID })
	a.events.Publish(SecretDeleted{a.detail(r, removed)})
	w.WriteHeader(http.StatusNoContent)
}

func (a *Account) Snapshot() ([]byte, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	return json.Marshal(seedState{Scopes: a.Scopes, Organizations: a.Organizations})
}

// Seed merges a partial account in, so a test names only what it cares about.
func (a *Account) Seed(raw []byte) error {
	var in seedState
	if err := json.Unmarshal(raw, &in); err != nil {
		return err
	}

	a.mu.Lock()
	defer a.mu.Unlock()
	if in.Scopes != nil {
		a.Scopes = in.Scopes
	}
	for slug, org := range in.Organizations {
		dst, ok := a.Organizations[slug]
		if !ok {
			dst = &Organization{Name: org.Name, Clusters: map[string]*Cluster{}}
			a.Organizations[slug] = dst
		}
		for id, c := range org.Clusters {
			dc, ok := dst.Clusters[id]
			if !ok {
				dc = &Cluster{Name: c.Name}
				dst.Clusters[id] = dc
			}
			for _, s := range c.Secrets {
				if s.ID == "" {
					a.nextID++
					s.ID = fmt.Sprintf("secret-%d", a.nextID)
				}
				dc.Secrets = append(dc.Secrets, s)
			}
		}
	}
	return nil
}

func (a *Account) cluster(w http.ResponseWriter, r *http.Request) (*Cluster, bool) {
	org, ok := a.Organizations[r.PathValue("org")]
	if !ok {
		writeErr(w, http.StatusNotFound, "No organization found")
		return nil, false
	}
	c, ok := org.Clusters[r.PathValue("cluster")]
	if !ok {
		writeErr(w, http.StatusNotFound, "No cluster found")
		return nil, false
	}
	return c, true
}

func (a *Account) secret(w http.ResponseWriter, r *http.Request) (*Secret, bool) {
	c, ok := a.cluster(w, r)
	if !ok {
		return nil, false
	}
	i := slices.IndexFunc(c.Secrets, func(s Secret) bool { return s.ID == r.PathValue("id") })
	if i < 0 {
		writeErr(w, http.StatusNotFound, "No secret found")
		return nil, false
	}
	return &c.Secrets[i], true
}

func (a *Account) detail(r *http.Request, s Secret) SecretDetail {
	return SecretDetail{OrgSlug: r.PathValue("org"), ClusterID: r.PathValue("cluster"), SecretID: s.ID, Key: s.Key}
}

// secretJSON leaves the value out, as Buildkite does, and answers null for an unset
// description or policy.
func secretJSON(s Secret) map[string]any {
	return map[string]any{"id": s.ID, "key": s.Key, "description": nullable(s.Description), "policy": nullable(s.Policy)}
}

func nullable(s string) any {
	if s == "" {
		return nil
	}
	return s
}

// writePage answers one page the way Buildkite does: page and per_page in the query,
// 30 items by default and at most 100, and a Link header naming the next page while
// there is one.
func writePage(w http.ResponseWriter, r *http.Request, items []map[string]any) {
	page, perPage := queryInt(r, "page", 1), min(queryInt(r, "per_page", 30), 100)
	start := min((page-1)*perPage, len(items))
	end := min(start+perPage, len(items))
	if end < len(items) {
		next := *r.URL
		q := next.Query()
		q.Set("page", strconv.Itoa(page+1))
		q.Set("per_page", strconv.Itoa(perPage))
		next.RawQuery = q.Encode()
		w.Header().Set("Link", fmt.Sprintf(`<https://%s%s>; rel="next"`, Service.Host(), next.RequestURI()))
	}
	writeJSON(w, http.StatusOK, items[start:end])
}

func queryInt(r *http.Request, name string, fallback int) int {
	n, err := strconv.Atoi(r.URL.Query().Get(name))
	if err != nil || n < 1 {
		return fallback
	}
	return n
}

func sortedKeys[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	return keys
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

// writeErr answers in Buildkite's error shape, which the product reads the message from.
func writeErr(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"message": msg})
}
