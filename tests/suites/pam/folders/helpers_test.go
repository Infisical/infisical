package folders_test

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
	"github.com/stretchr/testify/require"
)

const (
	productAdmin  = "admin"
	productMember = "member"

	roleAdmin     = "admin"
	roleOperator  = "operator"
	roleConnector = "connector"
	roleAuditor   = "auditor"
)

func requireStatus(t *testing.T, want int, res api.Responder) {
	t.Helper()
	b := res.Base()
	require.Equalf(t, want, b.StatusCode(), "body: %s", apierr.Body(b.Body))
}

func requireRefused(t *testing.T, want int, message string, res api.Responder) {
	t.Helper()
	requireStatus(t, want, res)
	require.Equal(t, message, apierr.Message(res.Base().Body))
}

func jsonBody(t *testing.T, v any) *bytes.Reader {
	t.Helper()
	raw, err := json.Marshal(v)
	require.NoError(t, err)
	return bytes.NewReader(raw)
}

// joinPam makes a user or machine identity a member of the organization's PAM product.
func joinPam(t *testing.T, tn *harness.Tenant, p *harness.Principal, role string) {
	t.Helper()
	ctx := t.Context()
	if p.Kind == harness.MachineIdentity {
		res, err := tn.Admin.API.AddPamProductIdentityMemberWithResponse(ctx, p.ID,
			api.AddPamProductIdentityMemberJSONRequestBody{Role: api.AddPamProductIdentityMemberJSONBodyRole(role)})
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, res)
		return
	}
	res, err := tn.Admin.API.AddPamProductUserMembersWithResponse(ctx, api.AddPamProductUserMembersJSONRequestBody{
		UserIds: &[]uuid.UUID{p.ID},
		Role:    api.AddPamProductUserMembersJSONBodyRole(role),
	})
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, res)
}

func joinPamGroup(t *testing.T, tn *harness.Tenant, g *fixture.Group) {
	t.Helper()
	res, err := tn.Admin.API.AddPamProductGroupMemberWithResponse(t.Context(), g.ID,
		api.AddPamProductGroupMemberJSONRequestBody{Role: api.AddPamProductGroupMemberJSONBodyRoleMember})
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, res)
}

// newPamUser is an organization member who belongs to the PAM product with the given role.
func newPamUser(t *testing.T, tn *harness.Tenant, productRole string) *harness.Principal {
	t.Helper()
	u := tn.NewUser(t)
	joinPam(t, tn, u, productRole)
	return u
}

func newPamIdentity(t *testing.T, tn *harness.Tenant) *harness.Principal {
	t.Helper()
	i := tn.NewMachineIdentity(t)
	joinPam(t, tn, i, productMember)
	return i
}

// grant gives a user or identity a role on a folder, as the given folder admin.
func grant(t *testing.T, as *harness.Principal, folder pam.Folder, p *harness.Principal, role string) {
	t.Helper()
	ctx := t.Context()
	if p.Kind == harness.MachineIdentity {
		res, err := as.API.AddPamFolderIdentityMemberWithResponse(ctx, folder.ID, p.ID,
			api.AddPamFolderIdentityMemberJSONRequestBody{Role: api.AddPamFolderIdentityMemberJSONBodyRole(role)})
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, res)
		return
	}
	res, err := as.API.AddPamFolderUserMemberWithResponse(ctx, folder.ID, p.ID,
		api.AddPamFolderUserMemberJSONRequestBody{Role: api.AddPamFolderUserMemberJSONBodyRole(role)})
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, res)
}

func grantGroup(t *testing.T, as *harness.Principal, folder pam.Folder, g *fixture.Group, role string) {
	t.Helper()
	res, err := as.API.AddPamFolderGroupMemberWithResponse(t.Context(), folder.ID, g.ID,
		api.AddPamFolderGroupMemberJSONRequestBody{Role: api.AddPamFolderGroupMemberJSONBodyRole(role)})
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, res)
}

// userRoles is the folder's user members by user ID, as the given folder admin reads them.
func userRoles(t *testing.T, as *harness.Principal, folder pam.Folder) map[uuid.UUID]string {
	t.Helper()
	res, err := as.API.ListPamFolderMembersWithResponse(t.Context(), folder.ID)
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, res)
	out := map[uuid.UUID]string{}
	for _, m := range res.JSON200.Members {
		require.NotNil(t, m.UserId)
		out[*m.UserId] = m.Role
	}
	return out
}

func groupRoles(t *testing.T, as *harness.Principal, folder pam.Folder) map[uuid.UUID]string {
	t.Helper()
	res, err := as.API.ListPamFolderGroupMembersWithResponse(t.Context(), folder.ID)
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, res)
	out := map[uuid.UUID]string{}
	for _, m := range res.JSON200.Members {
		require.NotNil(t, m.GroupId)
		out[*m.GroupId] = m.Role
	}
	return out
}

func identityRoles(t *testing.T, as *harness.Principal, folder pam.Folder) map[uuid.UUID]string {
	t.Helper()
	res, err := as.API.ListPamFolderIdentityMembersWithResponse(t.Context(), folder.ID)
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, res)
	out := map[uuid.UUID]string{}
	for _, m := range res.JSON200.Members {
		require.NotNil(t, m.IdentityId)
		out[*m.IdentityId] = m.Role
	}
	return out
}

// folderNames is every folder the caller can see, by ID.
func folderNames(t *testing.T, as *harness.Principal, params *api.ListPamFoldersParams) map[uuid.UUID]string {
	t.Helper()
	res, err := as.API.ListPamFoldersWithResponse(t.Context(), params)
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, res)
	out := map[uuid.UUID]string{}
	for _, f := range res.JSON200.Folders {
		out[f.Id] = f.Name
	}
	return out
}

// folderName reads a folder's name as the given folder member.
func folderName(t *testing.T, as *harness.Principal, folder pam.Folder) string {
	t.Helper()
	res, err := as.API.GetPamFolderByIdWithResponse(t.Context(), folder.ID)
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, res)
	return res.JSON200.Folder.Name
}

// accountSetup is what an account needs besides its folder.
type accountSetup struct {
	target *fixture.PostgresTarget
	tmpl   pam.Template
}

func newAccountSetup(t *testing.T, tn *harness.Tenant) accountSetup {
	t.Helper()
	return accountSetup{target: fixture.OpenPostgresTarget(t, tn), tmpl: pam.NewTemplate(t, tn, pam.NewOfflineGateway(t, tn))}
}

func (s accountSetup) newAccount(t *testing.T, tn *harness.Tenant, folder pam.Folder) pam.Account {
	t.Helper()
	return pam.NewAccount(t, tn, s.target, folder, s.tmpl)
}
