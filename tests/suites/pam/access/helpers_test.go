package access_test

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
	"github.com/google/uuid"
	openapi_types "github.com/oapi-codegen/runtime/types"
	"github.com/stretchr/testify/require"
)

const (
	notProductAdmin   = "Only PAM product admins can perform this action"
	notAccountMember  = "You are not a member of this pam-account."
	cannotModifySelf  = "You cannot modify your own membership"
	membershipMissing = "ProjectMembershipNotFound"
)

// No template policies: an offline gateway advertises no output masking.
type estate struct {
	target  *fixture.PostgresTarget
	gateway pam.Gateway
	folder  pam.Folder
	tmpl    pam.Template
	account pam.Account
}

// A launch needs a connected gateway for Infisical to issue session certificates.
func newEstate(t *testing.T, tn *harness.Tenant, launchable bool) estate {
	t.Helper()
	target := fixture.OpenPostgresTarget(t, tn)
	gw := pam.NewOfflineGateway(t, tn)
	if launchable {
		gw = pam.NewConnectedGateway(t, tn).Gateway
	}
	folder := pam.NewFolder(t, tn)
	tmpl := pam.NewTemplate(t, tn, gw, pam.WithPolicies(map[string]any{}))
	return estate{target: target, gateway: gw, folder: folder, tmpl: tmpl, account: pam.NewAccount(t, tn, target, folder, tmpl)}
}

func jsonBody(t *testing.T, v any) *bytes.Reader {
	t.Helper()
	raw, err := json.Marshal(v)
	require.NoError(t, err)
	return bytes.NewReader(raw)
}

func requireStatus(t *testing.T, want int, res api.Responder, err error, what string) {
	t.Helper()
	require.NoErrorf(t, err, "%s", what)
	b := res.Base()
	require.Equalf(t, want, b.StatusCode(), "%s: %s", what, apierr.Body(b.Body))
}

func requireAPIError(t *testing.T, res api.Responder, err error, status int, name, message string) {
	t.Helper()
	requireStatus(t, status, res, err, "the refused call")
	body := apierr.Public(t, res.Base().Body)
	require.Equal(t, name, body["error"])
	require.Equal(t, message, body["message"])
}

func addProductUser(t *testing.T, tn *harness.Tenant, u *harness.Principal, role api.AddPamProductUserMembersJSONBodyRole) {
	t.Helper()
	res, err := tn.Admin.API.AddPamProductUserMembersWithResponse(t.Context(), api.AddPamProductUserMembersJSONRequestBody{
		Role: role, UserIds: &[]openapi_types.UUID{u.ID},
	})
	requireStatus(t, http.StatusOK, res, err, "adding a user to PAM")
}

func addProductIdentity(t *testing.T, tn *harness.Tenant, id *harness.Principal, role api.AddPamProductIdentityMemberJSONBodyRole) {
	t.Helper()
	res, err := tn.Admin.API.AddPamProductIdentityMemberWithResponse(t.Context(), id.ID,
		api.AddPamProductIdentityMemberJSONRequestBody{Role: role})
	requireStatus(t, http.StatusOK, res, err, "adding an identity to PAM")
}

func addProductGroup(t *testing.T, tn *harness.Tenant, g *fixture.Group, role api.AddPamProductGroupMemberJSONBodyRole) {
	t.Helper()
	res, err := tn.Admin.API.AddPamProductGroupMemberWithResponse(t.Context(), g.ID,
		api.AddPamProductGroupMemberJSONRequestBody{Role: role})
	requireStatus(t, http.StatusOK, res, err, "adding a group to PAM")
}

func addFolderPrincipal(t *testing.T, tn *harness.Tenant, folder pam.Folder, p *harness.Principal, role string) {
	t.Helper()
	ctx := t.Context()
	if p.Kind == harness.User {
		res, err := tn.Admin.API.AddPamFolderUserMemberWithResponse(ctx, folder.ID, p.ID,
			api.AddPamFolderUserMemberJSONRequestBody{Role: api.AddPamFolderUserMemberJSONBodyRole(role)})
		requireStatus(t, http.StatusOK, res, err, "adding a user to a folder")
		return
	}
	res, err := tn.Admin.API.AddPamFolderIdentityMemberWithResponse(ctx, folder.ID, p.ID,
		api.AddPamFolderIdentityMemberJSONRequestBody{Role: api.AddPamFolderIdentityMemberJSONBodyRole(role)})
	requireStatus(t, http.StatusOK, res, err, "adding an identity to a folder")
}

func addFolderGroup(t *testing.T, tn *harness.Tenant, folder pam.Folder, g *fixture.Group, role api.AddPamFolderGroupMemberJSONBodyRole) {
	t.Helper()
	res, err := tn.Admin.API.AddPamFolderGroupMemberWithResponse(t.Context(), folder.ID, g.ID,
		api.AddPamFolderGroupMemberJSONRequestBody{Role: role})
	requireStatus(t, http.StatusOK, res, err, "adding a group to a folder")
}

func addAccountPrincipal(t *testing.T, tn *harness.Tenant, acct pam.Account, p *harness.Principal, role string) {
	t.Helper()
	ctx := t.Context()
	if p.Kind == harness.User {
		res, err := tn.Admin.API.AddPamAccountUserMemberWithResponse(ctx, acct.ID, p.ID,
			api.AddPamAccountUserMemberJSONRequestBody{Role: api.AddPamAccountUserMemberJSONBodyRole(role)})
		requireStatus(t, http.StatusOK, res, err, "adding a user to an account")
		return
	}
	res, err := tn.Admin.API.AddPamAccountIdentityMemberWithResponse(ctx, acct.ID, p.ID,
		api.AddPamAccountIdentityMemberJSONRequestBody{Role: api.AddPamAccountIdentityMemberJSONBodyRole(role)})
	requireStatus(t, http.StatusOK, res, err, "adding an identity to an account")
}

func groupWithUser(t *testing.T, tn *harness.Tenant) (*fixture.Group, *harness.Principal) {
	t.Helper()
	u := tn.NewUser(t)
	g := fixture.NewGroup(t, tn)
	g.AddUser(t, u)
	return g, u
}

type capabilities struct {
	ProductAdmin, ResourceAdmin, ViewSessions, ViewAuditLogs bool
}

func capabilitiesOf(t *testing.T, p *harness.Principal) capabilities {
	t.Helper()
	res, err := p.API.GetPamAccessCapabilitiesWithResponse(t.Context())
	requireStatus(t, http.StatusOK, res, err, "reading capabilities")
	c := res.JSON200
	return capabilities{c.IsProductAdmin, c.IsResourceAdmin, c.CanViewSessions, c.CanViewAuditLogs}
}

func productRole(t *testing.T, tn *harness.Tenant, memberID uuid.UUID) string {
	t.Helper()
	ctx := t.Context()
	users, err := tn.Admin.API.ListPamProductMembersWithResponse(ctx)
	requireStatus(t, http.StatusOK, users, err, "listing user members")
	for _, m := range users.JSON200.Members {
		if m.UserId != nil && *m.UserId == memberID {
			return m.Role
		}
	}
	groups, err := tn.Admin.API.ListPamProductGroupMembersWithResponse(ctx)
	requireStatus(t, http.StatusOK, groups, err, "listing group members")
	for _, m := range groups.JSON200.Members {
		if m.GroupId != nil && *m.GroupId == memberID {
			return m.Role
		}
	}
	ids, err := tn.Admin.API.ListPamProductIdentityMembersWithResponse(ctx)
	requireStatus(t, http.StatusOK, ids, err, "listing identity members")
	for _, m := range ids.JSON200.Members {
		if m.IdentityId != nil && *m.IdentityId == memberID {
			return m.Role
		}
	}
	return ""
}

type outcome struct {
	status int
	body   []byte
}

func reveal(t *testing.T, p *harness.Principal, acct pam.Account) outcome {
	t.Helper()
	res, err := p.API.GetPamAccountCredentialsWithResponse(t.Context(), acct.ID, api.GetPamAccountCredentialsJSONRequestBody{})
	require.NoError(t, err)
	return outcome{res.StatusCode(), res.Body}
}

func launch(t *testing.T, p *harness.Principal, acct pam.Account) outcome {
	t.Helper()
	res, err := p.API.PamAccountAccessWithResponse(t.Context(), api.PamAccountAccessJSONRequestBody{Path: acct.Path()})
	require.NoError(t, err)
	return outcome{res.StatusCode(), res.Body}
}

func requireAllowed(t *testing.T, o outcome) {
	t.Helper()
	require.Equalf(t, http.StatusOK, o.status, "%s", apierr.Body(o.body))
}

func requireNotAccountMember(t *testing.T, o outcome) {
	t.Helper()
	require.Equalf(t, http.StatusForbidden, o.status, "%s", apierr.Body(o.body))
	require.Equal(t, notAccountMember, apierr.Message(o.body))
}
