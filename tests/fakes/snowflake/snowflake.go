// Package snowflake fakes the login, query and logout calls of Snowflake's REST API, scoped by account host.
package snowflake

import (
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"testing"

	"github.com/Infisical/infisical/tests/infra/fakenet"
	"github.com/Infisical/infisical/tests/internal/id"
)

const domain = ".snowflakecomputing.com"

var Service = service{}

type service struct{}

func (service) Host() string { return "*" + domain }

func (service) Scope(r *http.Request) (string, bool) {
	host, _, _ := strings.Cut(r.Host, ":")
	account, ok := strings.CutSuffix(strings.ToLower(host), domain)
	return account, ok && account != "" && !strings.Contains(account, ".")
}

func (service) New(_ fakenet.Emitter) fakenet.Fake {
	a := &Account{Users: map[string]User{}, sessions: map[string]bool{}}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /session/v1/login-request", a.login)
	mux.HandleFunc("POST /queries/v1/query-request", a.query)
	mux.HandleFunc("POST /session", a.logout)
	a.mux = mux
	return a
}

// Account is one Snowflake account's users and the statements its sessions ran.
type Account struct {
	Users      map[string]User `json:"users"`
	Statements []string        `json:"statements"`

	mu       sync.Mutex
	sessions map[string]bool
	mux      *http.ServeMux
}

// User logs in with a password or a programmatic access token.
type User struct {
	Password string `json:"password,omitempty"`
	Token    string `json:"token,omitempty"`
}

func (a *Account) ServeHTTP(w http.ResponseWriter, r *http.Request) { a.mux.ServeHTTP(w, r) }

func (a *Account) login(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Data struct {
			LoginName     string `json:"LOGIN_NAME"`
			Password      string `json:"PASSWORD"`
			Token         string `json:"TOKEN"`
			Authenticator string `json:"AUTHENTICATOR"`
		} `json:"data"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		refuse(w, "390400", "The login request is not valid JSON.")
		return
	}
	a.mu.Lock()
	user, ok := a.Users[strings.ToUpper(body.Data.LoginName)]
	a.mu.Unlock()
	switch body.Data.Authenticator {
	case "", "SNOWFLAKE":
		ok = ok && user.Password != "" && user.Password == body.Data.Password
	case "PROGRAMMATIC_ACCESS_TOKEN":
		ok = ok && user.Token != "" && user.Token == body.Data.Token
	default:
		ok = false
	}
	if !ok {
		refuse(w, "390100", "Incorrect username or password was specified.")
		return
	}
	token := "fake-session-" + id.Hex(16)
	a.mu.Lock()
	a.sessions[token] = true
	a.mu.Unlock()
	q := r.URL.Query()
	writeJSON(w, map[string]any{"success": true, "data": map[string]any{
		"token": token, "masterToken": "fake-master-" + id.Hex(16), "parameters": []any{},
		"sessionInfo": map[string]string{
			"databaseName": q.Get("databaseName"), "schemaName": q.Get("schemaName"),
			"warehouseName": q.Get("warehouse"), "roleName": q.Get("roleName"),
		},
	}})
}

func (a *Account) session(r *http.Request) bool {
	token, ok := strings.CutPrefix(r.Header.Get("Authorization"), `Snowflake Token="`)
	a.mu.Lock()
	defer a.mu.Unlock()
	return ok && a.sessions[strings.TrimSuffix(token, `"`)]
}

func (a *Account) query(w http.ResponseWriter, r *http.Request) {
	if !a.session(r) {
		refuse(w, "390112", "Your session has expired. Please login again.")
		return
	}
	var body struct {
		SQLText string `json:"sqlText"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	a.mu.Lock()
	a.Statements = append(a.Statements, body.SQLText)
	a.mu.Unlock()
	writeJSON(w, map[string]any{"success": true, "data": map[string]any{
		"queryId": id.Hex(16), "queryResultFormat": "json", "total": 1,
		"rowtype": []map[string]any{{"name": "1", "type": "fixed", "nullable": false}},
		"rowset":  [][]any{{"1"}},
	}})
}

func (a *Account) logout(w http.ResponseWriter, r *http.Request) {
	if r.URL.Query().Get("delete") != "true" || !a.session(r) {
		refuse(w, "390112", "Your session has expired. Please login again.")
		return
	}
	writeJSON(w, map[string]any{"success": true, "data": nil})
}

// Snowflake answers a refused call with HTTP 200 and success false.
func refuse(w http.ResponseWriter, code, message string) {
	writeJSON(w, map[string]any{"success": false, "code": code, "message": message, "data": nil})
}

func writeJSON(w http.ResponseWriter, body any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(body)
}

func (a *Account) Snapshot() ([]byte, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	return json.Marshal(struct {
		Statements []string `json:"statements"`
	}{a.Statements})
}

func (a *Account) Seed(raw []byte) error {
	var in struct {
		Users map[string]User `json:"users"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return err
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	for name, u := range in.Users {
		a.Users[strings.ToUpper(name)] = u
	}
	return nil
}

// ControlPlane is a test's view of one account.
type ControlPlane struct {
	*fakenet.Scope[Account]
	Name string
}

// Open makes up an account only this test uses.
func Open(tt *testing.T, adminURL string) *ControlPlane {
	tt.Helper()
	name := "acct" + id.Hex(6)
	fakenet.Track(tt, adminURL, Service.Host(), name)
	return &ControlPlane{Scope: fakenet.Open[Account](tt, adminURL, Service.Host(), name), Name: name}
}

// AddUser lets a user log in with the given credential.
func (cp *ControlPlane) AddUser(tt *testing.T, name string, u User) {
	tt.Helper()
	cp.Seed(tt, map[string]any{"users": map[string]User{name: u}})
}
