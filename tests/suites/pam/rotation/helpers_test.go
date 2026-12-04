package rotation_test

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

type env struct {
	tn     *harness.Tenant
	target *fixture.PostgresTarget
	gw     pam.Gateway
	folder pam.Folder
	tmpl   pam.Template
}

func setupOnline(t *testing.T, opts ...pam.Option) *env {
	t.Helper()
	tn := harness.From(t).NewTenant(t)
	return newEnv(t, tn, pam.NewGateway(t, tn), opts...)
}

func setupOffline(t *testing.T, opts ...pam.Option) *env {
	t.Helper()
	tn := harness.From(t).NewTenant(t)
	return newEnv(t, tn, pam.NewOfflineGateway(t, tn), opts...)
}

func newEnv(t *testing.T, tn *harness.Tenant, gw pam.Gateway, opts ...pam.Option) *env {
	t.Helper()
	return &env{
		tn:     tn,
		target: fixture.OpenPostgresTarget(t, tn),
		gw:     gw,
		folder: pam.NewFolder(t, tn),
		tmpl:   pam.NewTemplate(t, tn, gw, opts...),
	}
}

func (e *env) account(t *testing.T) pam.Account {
	t.Helper()
	return pam.NewAccount(t, e.tn, e.target, e.folder, e.tmpl)
}

// Only an offline gateway or the target's superuser gets a chosen login past the connection test.
func (e *env) rawAccount(t *testing.T, folder pam.Folder, username, password string, port int) uuid.UUID {
	t.Helper()
	body := pam.AccountBody(e.target, folder, e.tmpl, "account-"+id.Short(), username, password)
	body["connectionDetails"].(map[string]any)["port"] = port
	raw, err := json.Marshal(body)
	require.NoError(t, err)
	res, err := e.tn.Admin.API.CreatePostgresPamAccountWithBodyWithResponse(t.Context(), "application/json", bytes.NewReader(raw))
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, res.StatusCode(), "creating an account: %s", apierr.Body(res.Body))
	return res.JSON200.Account.Id
}

// Never rotated, since every package shares the target superuser.
func (e *env) superuserAccount(t *testing.T) uuid.UUID {
	t.Helper()
	return e.rawAccount(t, e.folder, e.target.User, e.target.Password, e.target.Port)
}

func setRotationAccount(t *testing.T, p *harness.Principal, accountID uuid.UUID, rotatorID *uuid.UUID) *api.SetPamAccountRotationAccountResponse {
	t.Helper()
	res, err := p.API.SetPamAccountRotationAccountWithResponse(t.Context(), accountID,
		api.SetPamAccountRotationAccountJSONRequestBody{RotationAccountId: rotatorID})
	require.NoError(t, err)
	return res
}

func mustSetRotationAccount(t *testing.T, p *harness.Principal, accountID uuid.UUID, rotatorID uuid.UUID) {
	t.Helper()
	res := setRotationAccount(t, p, accountID, &rotatorID)
	require.Equalf(t, http.StatusOK, res.StatusCode(), "setting the rotation account: %s", apierr.Body(res.Body))
}

func rotate(t *testing.T, p *harness.Principal, accountID uuid.UUID) *api.RotatePamAccountCredentialsResponse {
	t.Helper()
	res, err := p.API.RotatePamAccountCredentialsWithResponse(t.Context(), accountID)
	require.NoError(t, err)
	return res
}

func mustRotate(t *testing.T, p *harness.Principal, accountID uuid.UUID) {
	t.Helper()
	res := rotate(t, p, accountID)
	require.Equalf(t, http.StatusOK, res.StatusCode(), "rotating: %s", apierr.Body(res.Body))
	require.Equal(t, "success", res.JSON200.RotationStatus)
}

func rotation(t *testing.T, p *harness.Principal, accountID uuid.UUID) *api.GetPamAccountRotationResponse {
	t.Helper()
	res, err := p.API.GetPamAccountRotationWithResponse(t.Context(), accountID)
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, res.StatusCode(), "reading the rotation: %s", apierr.Body(res.Body))
	return res
}

type credential struct {
	Username string `json:"username"`
	Password string `json:"password"`
}

func reveal(t *testing.T, p *harness.Principal, accountID uuid.UUID) credential {
	t.Helper()
	res, err := p.API.GetPamAccountCredentialsWithResponse(t.Context(), accountID, api.GetPamAccountCredentialsJSONRequestBody{})
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, res.StatusCode(), "revealing the credential: %s", apierr.Body(res.Body))
	var body struct {
		AccountType string     `json:"accountType"`
		Credentials credential `json:"credentials"`
	}
	require.NoError(t, json.Unmarshal(res.Body, &body))
	require.Equal(t, "postgres", body.AccountType)
	return body.Credentials
}

func health(t *testing.T, p *harness.Principal, accountID uuid.UUID) *api.GetPamAccountCredentialHealthResponse {
	t.Helper()
	res, err := p.API.GetPamAccountCredentialHealthWithResponse(t.Context(), accountID)
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, res.StatusCode(), "reading credential health: %s", apierr.Body(res.Body))
	return res
}

func checkHealth(t *testing.T, p *harness.Principal, accountID uuid.UUID) *api.CheckPamAccountCredentialHealthResponse {
	t.Helper()
	res, err := p.API.CheckPamAccountCredentialHealthWithResponse(t.Context(), accountID)
	require.NoError(t, err)
	return res
}

// newFolderMember is a PAM product member holding role on the folder alone.
func newFolderMember(t *testing.T, tn *harness.Tenant, folder pam.Folder, role api.AddPamFolderUserMemberJSONBodyRole) *harness.Principal {
	t.Helper()
	u := tn.NewUser(t, harness.OrgRole("member"))
	ids := []uuid.UUID{u.ID}
	pres, err := tn.Admin.API.AddPamProductUserMembersWithResponse(t.Context(), api.AddPamProductUserMembersJSONRequestBody{
		UserIds: &ids,
		Role:    api.AddPamProductUserMembersJSONBodyRoleMember,
	})
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, pres.StatusCode(), "adding a product member: %s", apierr.Body(pres.Body))
	fres, err := tn.Admin.API.AddPamFolderUserMemberWithResponse(t.Context(), folder.ID, u.ID,
		api.AddPamFolderUserMemberJSONRequestBody{Role: role})
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, fres.StatusCode(), "adding a folder member: %s", apierr.Body(fres.Body))
	return u
}
