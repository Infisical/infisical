package directgateway_test

import (
	"bytes"
	"context"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/stretchr/testify/require"
)

// Direct transport arrived in CLI 0.43.131.
const (
	directCLI = "cli/0.43.131"
	olderCLI  = "cli/0.43.130"
)

// The gateway bundled in the image does not advertise output masking.
var withoutOutputMasking = pam.WithPolicies(map[string]any{})

type env struct {
	tn     *harness.Tenant
	gw     pam.DirectGateway
	target *fixture.PostgresTarget
	folder pam.Folder
	tmpl   pam.Template
}

func newEnv(t *testing.T, tn *harness.Tenant, gw pam.DirectGateway) *env {
	t.Helper()
	return &env{
		tn:     tn,
		gw:     gw,
		target: fixture.OpenPostgresTarget(t, tn),
		folder: pam.NewFolder(t, tn),
		tmpl:   pam.NewTemplate(t, tn, gw.Gateway, withoutOutputMasking),
	}
}

func (e *env) account(t *testing.T) pam.Account {
	t.Helper()
	return pam.NewAccount(t, e.tn, e.target, e.folder, e.tmpl)
}

func (e *env) createAccount(t *testing.T, name, username, password string) *api.CreatePostgresPamAccountResponse {
	t.Helper()
	res, err := e.tn.Admin.API.CreatePostgresPamAccountWithBodyWithResponse(t.Context(), "application/json",
		jsonBody(t, pam.AccountBody(e.target, e.folder, e.tmpl, name, username, password)))
	require.NoError(t, err)
	return res
}

func (e *env) accountNames(t *testing.T) []string {
	t.Helper()
	res, err := e.tn.Admin.API.ListPamAccountsWithResponse(t.Context(), &api.ListPamAccountsParams{FolderId: &e.folder.ID})
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "listing accounts returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	names := []string{}
	for _, a := range res.JSON200.Accounts {
		names = append(names, a.Name)
	}
	return names
}

// access asks for a session the way the given CLI release does.
func (e *env) access(t *testing.T, userAgent string, acct pam.Account) *api.PamAccountAccessResponse {
	t.Helper()
	asCLI := api.WithRequestEditorFn(func(_ context.Context, req *http.Request) error {
		req.Header.Set("User-Agent", userAgent)
		return nil
	})
	c := e.tn.Client(t, e.tn.Admin.Token, asCLI)
	res, err := c.PamAccountAccessWithBodyWithResponse(t.Context(), "application/json", jsonBody(t, map[string]any{"path": acct.Path()}))
	require.NoError(t, err)
	return res
}

func accountName() string {
	return "account-" + id.Short()
}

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

func requirePEMCertificate(t *testing.T, text *string) {
	t.Helper()
	require.NotNil(t, text)
	block, _ := pem.Decode([]byte(*text))
	require.NotNilf(t, block, "not PEM: %q", *text)
	_, err := x509.ParseCertificate(block.Bytes)
	require.NoError(t, err)
}
