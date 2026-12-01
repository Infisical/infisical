package accounts_test

import (
	"bytes"
	"encoding/json"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

const jsonType = "application/json"

func jsonBody(t *testing.T, v any) *bytes.Reader {
	t.Helper()
	raw, err := json.Marshal(v)
	require.NoError(t, err)
	return bytes.NewReader(raw)
}

func requireStatus(t *testing.T, want int, res api.Responder) {
	t.Helper()
	require.Equalf(t, want, res.Base().StatusCode(), "body: %s", apierr.Body(res.Base().Body))
}

func requireRefused(t *testing.T, status int, message string, res api.Responder) {
	t.Helper()
	requireStatus(t, status, res)
	require.Equal(t, message, apierr.Message(res.Base().Body))
}

type pamEnv struct {
	tn     *harness.Tenant
	target *fixture.PostgresTarget
	gw     pam.Gateway
	folder pam.Folder
	tmpl   pam.Template
}

func newEnv(t *testing.T, tn *harness.Tenant, gw pam.Gateway) *pamEnv {
	t.Helper()
	return &pamEnv{
		tn:     tn,
		target: fixture.OpenPostgresTarget(t, tn),
		gw:     gw,
		folder: pam.NewFolder(t, tn),
		tmpl:   pam.NewTemplate(t, tn, gw),
	}
}

func offlineEnv(t *testing.T) *pamEnv {
	t.Helper()
	tn := harness.From(t).NewTenant(t)
	return newEnv(t, tn, pam.NewOfflineGateway(t, tn))
}

func onlineEnv(t *testing.T) *pamEnv {
	t.Helper()
	tn := harness.From(t).NewTenant(t)
	return newEnv(t, tn, pam.NewGateway(t, tn))
}

func (e *pamEnv) account(t *testing.T) pam.Account {
	t.Helper()
	return pam.NewAccount(t, e.tn, e.target, e.folder, e.tmpl)
}

func (e *pamEnv) body(name, username, password string) map[string]any {
	return pam.AccountBody(e.target, e.folder, e.tmpl, name, username, password)
}

func accountName() string { return "account-" + id.Short() }

func createAccount(t *testing.T, p *harness.Principal, body map[string]any) *api.CreatePostgresPamAccountResponse {
	t.Helper()
	res, err := p.API.CreatePostgresPamAccountWithBodyWithResponse(t.Context(), jsonType, jsonBody(t, body))
	require.NoError(t, err)
	return res
}

func updateAccount(t *testing.T, p *harness.Principal, accountID uuid.UUID, body map[string]any) *api.UpdatePostgresPamAccountResponse {
	t.Helper()
	res, err := p.API.UpdatePostgresPamAccountWithBodyWithResponse(t.Context(), accountID, jsonType, jsonBody(t, body))
	require.NoError(t, err)
	return res
}

func passwordCredentials(username, password string) map[string]any {
	return map[string]any{"authMethod": "password", "username": username, "password": password}
}

func withConnection(body map[string]any, key string, value any) map[string]any {
	body["connectionDetails"].(map[string]any)[key] = value
	return body
}

func accountNames(t *testing.T, p *harness.Principal, folder pam.Folder) []string {
	t.Helper()
	res, err := p.API.ListPamAccountsWithResponse(t.Context(), &api.ListPamAccountsParams{FolderId: &folder.ID})
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "listing accounts returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	names := []string{}
	for _, a := range res.JSON200.Accounts {
		names = append(names, a.Name)
	}
	return names
}

// The generated getPamAccount body is a union by account type, so it is read by hand.
type accountView struct {
	ID                uuid.UUID      `json:"id"`
	Name              string         `json:"name"`
	Description       *string        `json:"description"`
	FolderID          uuid.UUID      `json:"folderId"`
	TemplateID        uuid.UUID      `json:"templateId"`
	AccountType       string         `json:"accountType"`
	ConnectionDetails map[string]any `json:"connectionDetails"`
	Credentials       map[string]any `json:"credentials"`
}

func getAccount(t *testing.T, p *harness.Principal, accountID uuid.UUID) accountView {
	t.Helper()
	res, err := p.API.GetPamAccountWithResponse(t.Context(), accountID)
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, res)
	var v struct {
		Account accountView `json:"account"`
	}
	require.NoError(t, json.Unmarshal(res.Body, &v))
	require.Equal(t, accountID, v.Account.ID)
	return v.Account
}

func revealCredentials(t *testing.T, p *harness.Principal, accountID uuid.UUID) *api.GetPamAccountCredentialsResponse {
	t.Helper()
	res, err := p.API.GetPamAccountCredentialsWithResponse(t.Context(), accountID, api.GetPamAccountCredentialsJSONRequestBody{})
	require.NoError(t, err)
	return res
}

func revealedPassword(t *testing.T, p *harness.Principal, accountID uuid.UUID) string {
	t.Helper()
	res := revealCredentials(t, p, accountID)
	requireStatus(t, http.StatusOK, res)
	var v struct {
		AccountType string `json:"accountType"`
		Credentials struct {
			Username string `json:"username"`
			Password string `json:"password"`
		} `json:"credentials"`
	}
	require.NoError(t, json.Unmarshal(res.Body, &v))
	require.Equal(t, "postgres", v.AccountType)
	return v.Credentials.Password
}

func addProductUser(t *testing.T, tn *harness.Tenant, u *harness.Principal) {
	t.Helper()
	res, err := tn.Admin.API.AddPamProductUserMembersWithResponse(t.Context(), api.AddPamProductUserMembersJSONRequestBody{
		UserIds: &[]uuid.UUID{u.ID},
		Role:    api.AddPamProductUserMembersJSONBodyRoleMember,
	})
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, res)
}

func addProductIdentity(t *testing.T, tn *harness.Tenant, mi *harness.Principal) {
	t.Helper()
	res, err := tn.Admin.API.AddPamProductIdentityMemberWithResponse(t.Context(), mi.ID, api.AddPamProductIdentityMemberJSONRequestBody{
		Role: api.AddPamProductIdentityMemberJSONBodyRoleMember,
	})
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, res)
}

func addProductGroup(t *testing.T, tn *harness.Tenant, g *fixture.Group) {
	t.Helper()
	res, err := tn.Admin.API.AddPamProductGroupMemberWithResponse(t.Context(), g.ID, api.AddPamProductGroupMemberJSONRequestBody{
		Role: api.AddPamProductGroupMemberJSONBodyRoleMember,
	})
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, res)
}

func pamMember(t *testing.T, tn *harness.Tenant) *harness.Principal {
	t.Helper()
	u := tn.NewUser(t)
	addProductUser(t, tn, u)
	return u
}

func addAccountUser(t *testing.T, tn *harness.Tenant, accountID uuid.UUID, u *harness.Principal, role api.AddPamAccountUserMemberJSONBodyRole) {
	t.Helper()
	res, err := tn.Admin.API.AddPamAccountUserMemberWithResponse(t.Context(), accountID, u.ID, api.AddPamAccountUserMemberJSONRequestBody{Role: role})
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, res)
}

func accountMember(t *testing.T, tn *harness.Tenant, accountID uuid.UUID, role api.AddPamAccountUserMemberJSONBodyRole) *harness.Principal {
	t.Helper()
	u := pamMember(t, tn)
	addAccountUser(t, tn, accountID, u, role)
	return u
}

type member struct {
	UserID     *uuid.UUID
	GroupID    *uuid.UUID
	IdentityID *uuid.UUID
	Role       string
}

func userMembers(t *testing.T, p *harness.Principal, accountID uuid.UUID) []member {
	t.Helper()
	res, err := p.API.ListPamAccountMembersWithResponse(t.Context(), accountID)
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "listing user members returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	out := []member{}
	for _, m := range res.JSON200.Members {
		out = append(out, member{UserID: m.UserId, GroupID: m.GroupId, IdentityID: m.IdentityId, Role: m.Role})
	}
	return out
}

func groupMembers(t *testing.T, p *harness.Principal, accountID uuid.UUID) []member {
	t.Helper()
	res, err := p.API.ListPamAccountGroupMembersWithResponse(t.Context(), accountID)
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "listing group members returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	out := []member{}
	for _, m := range res.JSON200.Members {
		out = append(out, member{UserID: m.UserId, GroupID: m.GroupId, IdentityID: m.IdentityId, Role: m.Role})
	}
	return out
}

func identityMembers(t *testing.T, p *harness.Principal, accountID uuid.UUID) []member {
	t.Helper()
	res, err := p.API.ListPamAccountIdentityMembersWithResponse(t.Context(), accountID)
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "listing identity members returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	out := []member{}
	for _, m := range res.JSON200.Members {
		out = append(out, member{UserID: m.UserId, GroupID: m.GroupId, IdentityID: m.IdentityId, Role: m.Role})
	}
	return out
}

func userMember(u *harness.Principal, role string) member {
	return member{UserID: &u.ID, Role: role}
}
