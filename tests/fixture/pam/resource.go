package pam

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

// Folder groups accounts and carries their membership and approval settings.
type Folder struct {
	ID   uuid.UUID
	Name string
}

// Template holds the settings and policies its accounts inherit.
type Template struct {
	ID   uuid.UUID
	Name string
}

// Account is a PostgreSQL PAM account on a role of the target database.
type Account struct {
	ID       uuid.UUID
	Name     string
	Folder   Folder
	Username string
	Password string
}

// Path is how a session names the account.
func (a Account) Path() string { return a.Folder.Name + "/" + a.Name }

type options struct {
	as          *harness.Principal
	policies    map[string]any
	settings    map[string]any
	accountType string
}

// Option adjusts a PAM fixture.
type Option func(*options)

// As creates the resource as another principal than the tenant's admin.
func As(p *harness.Principal) Option { return func(o *options) { o.as = p } }

// WithPolicies sets a template's policies, keyed by policy type.
func WithPolicies(p map[string]any) Option { return func(o *options) { o.policies = p } }

// WithSettings sets a template's settings.
func WithSettings(s map[string]any) Option { return func(o *options) { o.settings = s } }

// OfType makes a template for another account type than PostgreSQL.
func OfType(accountType string) Option { return func(o *options) { o.accountType = accountType } }

func resolve(tn *harness.Tenant, opts []Option) options {
	o := options{as: tn.Admin, accountType: "postgres"}
	for _, opt := range opts {
		opt(&o)
	}
	return o
}

// NewFolder creates a folder.
func NewFolder(tt *testing.T, tn *harness.Tenant, opts ...Option) Folder {
	tt.Helper()
	o := resolve(tn, opts)
	name := "folder-" + id.Short()
	res, err := o.as.API.CreatePamFolderWithResponse(tt.Context(), api.CreatePamFolderJSONRequestBody{Name: name})
	require.NoError(tt, err)
	require.NotNilf(tt, res.JSON200, "creating a folder returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return Folder{ID: res.JSON200.Folder.Id, Name: name}
}

// NewTemplate creates an account template, PostgreSQL unless OfType says otherwise, whose accounts default to the gateway.
func NewTemplate(tt *testing.T, tn *harness.Tenant, gw Gateway, opts ...Option) Template {
	tt.Helper()
	o := resolve(tn, opts)
	name := "template-" + id.Short()
	body := map[string]any{"name": name, "type": o.accountType, "gatewayId": gw.ID}
	if o.policies != nil {
		body["policies"] = o.policies
	}
	if o.settings != nil {
		body["settings"] = o.settings
	}
	res, err := o.as.API.CreatePamAccountTemplateWithBodyWithResponse(tt.Context(), "application/json", JSONBody(tt, body))
	require.NoError(tt, err)
	require.NotNilf(tt, res.JSON200, "creating a template returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return Template{ID: res.JSON200.Template.Id, Name: name}
}

// AccountBody is the create body for a PostgreSQL account on a role of the target.
func AccountBody(target *fixture.PostgresTarget, folder Folder, tmpl Template, name, username, password string) map[string]any {
	return map[string]any{
		"name":       name,
		"folderId":   folder.ID,
		"templateId": tmpl.ID,
		"connectionDetails": map[string]any{
			"host": target.Host, "port": target.Port, "database": target.Database,
			"sslEnabled": false, "sslRejectUnauthorized": false,
		},
		"credentials": map[string]any{"authMethod": "password", "username": username, "password": password},
	}
}

func NewAccount(tt *testing.T, tn *harness.Tenant, target *fixture.PostgresTarget, folder Folder, tmpl Template, opts ...Option) Account {
	tt.Helper()
	o := resolve(tn, opts)
	username, password := target.NewRole(tt)
	name := "account-" + id.Short()
	res, err := o.as.API.CreatePostgresPamAccountWithBodyWithResponse(tt.Context(), "application/json",
		JSONBody(tt, AccountBody(target, folder, tmpl, name, username, password)))
	require.NoError(tt, err)
	require.Equalf(tt, http.StatusOK, res.StatusCode(), "creating an account: %s", apierr.Body(res.Body))
	return Account{ID: res.JSON200.Account.Id, Name: name, Folder: folder, Username: username, Password: password}
}
