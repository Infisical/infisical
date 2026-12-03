package discovery_test

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/Infisical/infisical/tests/internal/wait"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

// env is a tenant with a PostgreSQL credential account a discovery source can scan with.
type env struct {
	tn     *harness.Tenant
	target *fixture.PostgresTarget
	gw     pam.Gateway
	folder pam.Folder
	tmpl   pam.Template
	cred   pam.Account
}

func newEnv(t *testing.T, h *harness.Stack, online bool) env {
	t.Helper()
	return newEnvFor(t, h.NewTenant(t), online)
}

func newEnvFor(t *testing.T, tn *harness.Tenant, online bool) env {
	t.Helper()
	target := fixture.OpenPostgresTarget(t, tn)
	gw := pam.NewOfflineGateway(t, tn)
	if online {
		gw = pam.NewGateway(t, tn)
	}
	folder := pam.NewFolder(t, tn)
	tmpl := pam.NewTemplate(t, tn, gw)
	return env{tn: tn, target: target, gw: gw, folder: folder, tmpl: tmpl, cred: pam.NewAccount(t, tn, target, folder, tmpl)}
}

func (e env) sourceBody(name string) map[string]any {
	return map[string]any{
		"name":                name,
		"credentialAccountId": e.cred.ID,
		"gatewayId":           e.gw.ID,
		"configuration": map[string]any{
			"hosts":                []string{e.target.Host},
			"credentialAccountIds": []uuid.UUID{e.cred.ID},
		},
	}
}

func (e env) fingerprint(role string) string {
	return fmt.Sprintf("%s:%d:%s", e.target.Host, e.target.Port, role)
}

func (e env) machine() string { return fmt.Sprintf("%s:%d", e.target.Host, e.target.Port) }

type source struct {
	ID   uuid.UUID
	Name string
}

func createSourceRes(t *testing.T, as *harness.Principal, body map[string]any) *api.CreatePostgresPamDiscoverySourceResponse {
	t.Helper()
	res, err := as.API.CreatePostgresPamDiscoverySourceWithBodyWithResponse(t.Context(), "application/json", jsonBody(t, body))
	require.NoError(t, err)
	return res
}

func (e env) newSource(t *testing.T) source {
	t.Helper()
	name := "src-" + id.Short()
	res := createSourceRes(t, e.tn.Admin, e.sourceBody(name))
	require.NotNilf(t, res.JSON200, "creating a discovery source returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return source{ID: res.JSON200.Source.Id, Name: name}
}

func jsonBody(t *testing.T, v any) *bytes.Reader {
	t.Helper()
	raw, err := json.Marshal(v)
	require.NoError(t, err)
	return bytes.NewReader(raw)
}

type machineError struct {
	Machine string `json:"machine"`
	Error   string `json:"error"`
}

type run struct {
	ID              uuid.UUID       `json:"id"`
	Status          string          `json:"status"`
	ErrorMessage    *string         `json:"errorMessage"`
	MachineErrors   json.RawMessage `json:"machineErrors"`
	DiscoveredCount *float64        `json:"discoveredCount"`
	DependencyCount *float64        `json:"dependencyCount"`
}

func (r run) machineErrors(t *testing.T) []machineError {
	t.Helper()
	raw := r.MachineErrors
	var s string
	if json.Unmarshal(raw, &s) == nil {
		raw = []byte(s)
	}
	var out []machineError
	if len(raw) == 0 || string(raw) == "null" {
		return out
	}
	require.NoErrorf(t, json.Unmarshal(raw, &out), "machineErrors: %s", r.MachineErrors)
	return out
}

func listRuns(t *testing.T, as *harness.Principal, sourceID uuid.UUID) []run {
	t.Helper()
	res, err := as.API.ListPamDiscoveryRunsWithResponse(t.Context(), sourceID, nil)
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, res.StatusCode(), "listing runs: %s", apierr.Body(res.Body))
	var body struct {
		Runs []run `json:"runs"`
	}
	require.NoError(t, json.Unmarshal(res.Body, &body))
	return body.Runs
}

func triggerScan(t *testing.T, as *harness.Principal, sourceID uuid.UUID) {
	t.Helper()
	res, err := as.API.ScanPostgresPamDiscoverySourceWithResponse(t.Context(), sourceID)
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, res.StatusCode(), "starting a scan: %s", apierr.Body(res.Body))
}

// scan starts a scan and returns its run once the product records it finished.
func (e env) scan(t *testing.T, sourceID uuid.UUID) run {
	t.Helper()
	before := len(listRuns(t, e.tn.Admin, sourceID))
	triggerScan(t, e.tn.Admin, sourceID)
	var last run
	wait.Until(t, "the scan run to finish", func() bool {
		runs := listRuns(t, e.tn.Admin, sourceID)
		if len(runs) <= before {
			return false
		}
		last = runs[0]
		return last.Status != "running"
	})
	return last
}

type discovered struct {
	ID          uuid.UUID `json:"id"`
	Name        string    `json:"name"`
	Fingerprint string    `json:"fingerprint"`
	AccountType string    `json:"accountType"`
}

// staged is every discovered account the source holds for import, across pages.
func staged(t *testing.T, as *harness.Principal, sourceID uuid.UUID) []discovered {
	t.Helper()
	var out []discovered
	for offset := float32(0); ; offset += 100 {
		res, err := as.API.ListPamDiscoveredAccountsWithResponse(t.Context(), sourceID,
			&api.ListPamDiscoveredAccountsParams{Offset: new(offset), Limit: new(float32(100))})
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "listing discovered accounts: %s", apierr.Body(res.Body))
		var body struct {
			DiscoveredAccounts []discovered `json:"discoveredAccounts"`
		}
		require.NoError(t, json.Unmarshal(res.Body, &body))
		out = append(out, body.DiscoveredAccounts...)
		if len(body.DiscoveredAccounts) < 100 {
			return out
		}
	}
}

func (e env) stagedRole(t *testing.T, sourceID uuid.UUID, role string) (discovered, bool) {
	t.Helper()
	for _, d := range staged(t, e.tn.Admin, sourceID) {
		if d.Fingerprint == e.fingerprint(role) {
			return d, true
		}
	}
	return discovered{}, false
}

type importResult struct {
	DiscoveredAccountID string  `json:"discoveredAccountId"`
	Status              string  `json:"status"`
	AccountID           *string `json:"accountId"`
	Name                *string `json:"name"`
	Message             *string `json:"message"`
}

func importAs(t *testing.T, as *harness.Principal, sourceID uuid.UUID, body map[string]any) (*api.ImportPamDiscoveredAccountsResponse, []importResult) {
	t.Helper()
	res, err := as.API.ImportPamDiscoveredAccountsWithBodyWithResponse(t.Context(), sourceID, "application/json", jsonBody(t, body))
	require.NoError(t, err)
	var out struct {
		Results []importResult `json:"results"`
	}
	if res.StatusCode() == http.StatusOK {
		require.NoError(t, json.Unmarshal(res.Body, &out))
	}
	return res, out.Results
}

func (e env) importBody(discoveredID uuid.UUID, name string) map[string]any {
	return map[string]any{
		"folderId": e.folder.ID,
		"accounts": []map[string]any{{"discoveredAccountId": discoveredID, "templateId": e.tmpl.ID, "name": name}},
	}
}

// importOne imports a discovered account and returns the managed account's id.
func (e env) importOne(t *testing.T, sourceID, discoveredID uuid.UUID, name string) uuid.UUID {
	t.Helper()
	res, results := importAs(t, e.tn.Admin, sourceID, e.importBody(discoveredID, name))
	require.Equalf(t, http.StatusOK, res.StatusCode(), "importing: %s", apierr.Body(res.Body))
	require.Len(t, results, 1)
	require.Equalf(t, "imported", results[0].Status, "import result: %+v", results[0])
	require.NotNil(t, results[0].AccountID)
	return uuid.MustParse(*results[0].AccountID)
}

type managedAccount struct {
	ID      uuid.UUID
	Name    string
	IsStale bool
}

func accountsInFolder(t *testing.T, as *harness.Principal, folderID uuid.UUID) []managedAccount {
	t.Helper()
	res, err := as.API.ListPamAccountsWithResponse(t.Context(), &api.ListPamAccountsParams{FolderId: new(folderID)})
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "listing accounts returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	var out []managedAccount
	for _, a := range res.JSON200.Accounts {
		out = append(out, managedAccount{ID: a.Id, Name: a.Name, IsStale: a.IsStale})
	}
	return out
}

func accountNamed(t *testing.T, as *harness.Principal, folderID uuid.UUID, name string) []managedAccount {
	t.Helper()
	var out []managedAccount
	for _, a := range accountsInFolder(t, as, folderID) {
		if a.Name == name {
			out = append(out, a)
		}
	}
	return out
}

func accountUsername(t *testing.T, as *harness.Principal, accountID uuid.UUID) string {
	t.Helper()
	res, err := as.API.GetPamAccountWithResponse(t.Context(), accountID)
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, res.StatusCode(), "reading the account: %s", apierr.Body(res.Body))
	var body struct {
		Account struct {
			Credentials struct {
				Username string `json:"username"`
			} `json:"credentials"`
		} `json:"account"`
	}
	require.NoError(t, json.Unmarshal(res.Body, &body))
	return body.Account.Credentials.Username
}

func sourceIDs(t *testing.T, as *harness.Principal) []uuid.UUID {
	t.Helper()
	res, err := as.API.ListPamDiscoverySourcesWithResponse(t.Context(), nil)
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "listing sources returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	var out []uuid.UUID
	for _, s := range res.JSON200.Sources {
		out = append(out, s.Id)
	}
	return out
}

func getSource(t *testing.T, as *harness.Principal, sourceID uuid.UUID) *api.GetPostgresPamDiscoverySourceResponse {
	t.Helper()
	res, err := as.API.GetPostgresPamDiscoverySourceWithResponse(t.Context(), sourceID)
	require.NoError(t, err)
	return res
}

// newPamMember is a user who belongs to PAM as a product member, not an admin.
func newPamMember(t *testing.T, tn *harness.Tenant) *harness.Principal {
	t.Helper()
	member := tn.NewUser(t)
	res, err := tn.Admin.API.AddPamProductUserMembersWithResponse(t.Context(), api.AddPamProductUserMembersJSONRequestBody{
		UserIds: &[]uuid.UUID{member.ID},
		Role:    api.AddPamProductUserMembersJSONBodyRoleMember,
	})
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, res.StatusCode(), "adding a PAM member: %s", apierr.Body(res.Body))
	return member
}

type staleAccount struct {
	AccountID string
	Name      string
	FolderID  *string
}

func staleAccounts(t *testing.T, as *harness.Principal, sourceID uuid.UUID) []staleAccount {
	t.Helper()
	res, err := as.API.ListPamStaleAccountsWithResponse(t.Context(), sourceID, nil)
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "listing stale accounts returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	var out []staleAccount
	for _, a := range res.JSON200.Accounts {
		out = append(out, staleAccount{AccountID: a.AccountId, Name: a.Name, FolderID: a.FolderId})
	}
	return out
}
