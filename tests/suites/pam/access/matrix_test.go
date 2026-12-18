package access_test

import (
	"encoding/json"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/stretchr/testify/require"
)

type operation struct {
	claim  string
	do     func(t *testing.T, tn *harness.Tenant, est estate, p *harness.Principal) (status int, body []byte, name string)
	exists func(t *testing.T, tn *harness.Tenant, name string) bool
}

const (
	opCreateFolder   = "create a folder"
	opCreateTemplate = "create a template"
	opCreateAccount  = "create an account in the folder"
	opReadAccount    = "read the account"
	opReveal         = "reveal the account's credentials"
	opLaunch         = "launch a session on the account"
	opManageMembers  = "add a product member"
)

var operations = []operation{
	{
		claim: opCreateFolder,
		do: func(t *testing.T, _ *harness.Tenant, _ estate, p *harness.Principal) (int, []byte, string) {
			name := "m-" + id.Short()
			res, err := p.API.CreatePamFolderWithResponse(t.Context(), api.CreatePamFolderJSONRequestBody{Name: name})
			require.NoError(t, err)
			return res.StatusCode(), res.Body, name
		},
		exists: folderExists,
	},
	{
		claim: opCreateTemplate,
		do: func(t *testing.T, _ *harness.Tenant, _ estate, p *harness.Principal) (int, []byte, string) {
			name := "t-" + id.Short()
			res, err := p.API.CreatePamAccountTemplateWithBodyWithResponse(t.Context(), "application/json",
				pam.JSONBody(t, map[string]any{"name": name, "type": "postgres", "policies": map[string]any{}}))
			require.NoError(t, err)
			return res.StatusCode(), res.Body, name
		},
		exists: func(t *testing.T, tn *harness.Tenant, name string) bool {
			res, err := tn.Admin.API.ListPamAccountTemplatesWithResponse(t.Context(), nil)
			require.NoErrorf(t, err, "listing templates")
			pam.RequireStatus(t, http.StatusOK, res)
			for _, tmpl := range res.JSON200.Templates {
				if tmpl.Name == name {
					return true
				}
			}
			return false
		},
	},
	{
		claim: opCreateAccount,
		do: func(t *testing.T, _ *harness.Tenant, est estate, p *harness.Principal) (int, []byte, string) {
			name := "a-" + id.Short()
			user, password := est.target.NewRole(t)
			res, err := p.API.CreatePostgresPamAccountWithBodyWithResponse(t.Context(), "application/json",
				pam.JSONBody(t, pam.AccountBody(est.target, est.folder, est.tmpl, name, user, password)))
			require.NoError(t, err)
			return res.StatusCode(), res.Body, name
		},
		exists: accountExists,
	},
	{
		claim: opReadAccount,
		do: func(t *testing.T, _ *harness.Tenant, est estate, p *harness.Principal) (int, []byte, string) {
			res, err := p.API.GetPamAccountWithResponse(t.Context(), est.account.ID)
			require.NoError(t, err)
			return res.StatusCode(), res.Body, ""
		},
	},
	{
		claim: opReveal,
		do: func(t *testing.T, _ *harness.Tenant, est estate, p *harness.Principal) (int, []byte, string) {
			o := reveal(t, p, est.account)
			return o.status, o.body, ""
		},
	},
	{
		claim: opLaunch,
		do: func(t *testing.T, _ *harness.Tenant, est estate, p *harness.Principal) (int, []byte, string) {
			o := launch(t, p, est.account)
			if o.status != http.StatusOK {
				return o.status, o.body, ""
			}
			var started struct {
				SessionID string `json:"sessionId"`
			}
			require.NoError(t, json.Unmarshal(o.body, &started))
			require.NotEmptyf(t, started.SessionID, "the launch named no session: %s", apierr.Body(o.body))
			return o.status, o.body, started.SessionID
		},
		// A refused launch names no session, so it must leave none at all.
		exists: func(t *testing.T, tn *harness.Tenant, sessionID string) bool {
			res, err := tn.Admin.API.ListPamSessionsWithResponse(t.Context(), &api.ListPamSessionsParams{})
			require.NoErrorf(t, err, "listing sessions")
			pam.RequireStatus(t, http.StatusOK, res)
			if sessionID == "" {
				return len(res.JSON200.Sessions) > 0
			}
			for _, s := range res.JSON200.Sessions {
				if s.Id.String() == sessionID {
					return true
				}
			}
			return false
		},
	},
	{
		claim: opManageMembers,
		do: func(t *testing.T, tn *harness.Tenant, _ estate, p *harness.Principal) (int, []byte, string) {
			newcomer := tn.NewMachineIdentity(t)
			res, err := p.API.AddPamProductIdentityMemberWithResponse(t.Context(), newcomer.ID,
				api.AddPamProductIdentityMemberJSONRequestBody{Role: "member"})
			require.NoError(t, err)
			return res.StatusCode(), res.Body, newcomer.ID.String()
		},
		exists: func(t *testing.T, tn *harness.Tenant, identityID string) bool {
			res, err := tn.Admin.API.ListPamProductIdentityMembersWithResponse(t.Context())
			require.NoErrorf(t, err, "listing identity members")
			pam.RequireStatus(t, http.StatusOK, res)
			for _, m := range res.JSON200.Members {
				if m.IdentityId != nil && m.IdentityId.String() == identityID {
					return true
				}
			}
			return false
		},
	},
}

func folderExists(t *testing.T, tn *harness.Tenant, name string) bool {
	t.Helper()
	all := api.ListPamFoldersParamsIncludeNonMemberFoldersTrue
	res, err := tn.Admin.API.ListPamFoldersWithResponse(t.Context(), &api.ListPamFoldersParams{IncludeNonMemberFolders: &all})
	require.NoErrorf(t, err, "listing folders")
	pam.RequireStatus(t, http.StatusOK, res)
	for _, f := range res.JSON200.Folders {
		if f.Name == name {
			return true
		}
	}
	return false
}

func accountExists(t *testing.T, tn *harness.Tenant, name string) bool {
	t.Helper()
	res, err := tn.Admin.API.ListPamAccountsWithResponse(t.Context(), nil)
	require.NoErrorf(t, err, "listing accounts")
	pam.RequireStatus(t, http.StatusOK, res)
	for _, a := range res.JSON200.Accounts {
		if a.Name == name {
			return true
		}
	}
	return false
}

func allowed(ops ...string) map[string]bool {
	m := make(map[string]bool, len(ops))
	for _, op := range ops {
		m[op] = true
	}
	return m
}

func TestPamPermissions_Matrix(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	productAdmin := allowed(opCreateFolder, opCreateTemplate, opManageMembers)
	operator := allowed(opReadAccount, opReveal, opLaunch)
	connector := allowed(opReadAccount, opLaunch)

	actors := []struct {
		name     string
		allow    map[string]bool
		newActor func(t *testing.T, tn *harness.Tenant, est estate) *harness.Principal
	}{
		{"as an organization admin user outside PAM", allowed(), func(t *testing.T, tn *harness.Tenant, _ estate) *harness.Principal {
			return tn.NewUser(t, harness.OrgRole("admin"))
		}},
		{"as an organization admin identity outside PAM", allowed(), func(t *testing.T, tn *harness.Tenant, _ estate) *harness.Principal {
			return tn.NewMachineIdentity(t, harness.OrgRole("admin"))
		}},
		{"as an organization member identity outside PAM", allowed(), func(t *testing.T, tn *harness.Tenant, _ estate) *harness.Principal {
			return tn.NewMachineIdentity(t)
		}},
		{"as a PAM admin user with no folder role", productAdmin, func(t *testing.T, tn *harness.Tenant, _ estate) *harness.Principal {
			u := tn.NewUser(t)
			addProductUser(t, tn, u, "admin")
			return u
		}},
		{"as a PAM admin identity with no folder role", productAdmin, func(t *testing.T, tn *harness.Tenant, _ estate) *harness.Principal {
			i := tn.NewMachineIdentity(t)
			addProductIdentity(t, tn, i, "admin")
			return i
		}},
		{"as a user of a PAM admin group", productAdmin, func(t *testing.T, tn *harness.Tenant, _ estate) *harness.Principal {
			g, u := groupWithUser(t, tn)
			addProductGroup(t, tn, g, "admin")
			return u
		}},
		{"as a PAM member user with no folder role", allowed(), func(t *testing.T, tn *harness.Tenant, _ estate) *harness.Principal {
			u := tn.NewUser(t)
			addProductUser(t, tn, u, "member")
			return u
		}},
		{"as a PAM member identity operating the folder", operator, func(t *testing.T, tn *harness.Tenant, est estate) *harness.Principal {
			i := tn.NewMachineIdentity(t)
			addProductIdentity(t, tn, i, "member")
			addFolderPrincipal(t, tn, est.folder, i, "operator")
			return i
		}},
		{"as a PAM member user connecting through the folder", connector, func(t *testing.T, tn *harness.Tenant, est estate) *harness.Principal {
			u := tn.NewUser(t)
			addProductUser(t, tn, u, "member")
			addFolderPrincipal(t, tn, est.folder, u, "connector")
			return u
		}},
		{"as a user of a group administering the folder", allowed(opCreateAccount, opReadAccount, opReveal, opLaunch), func(t *testing.T, tn *harness.Tenant, est estate) *harness.Principal {
			g, u := groupWithUser(t, tn)
			addProductGroup(t, tn, g, "member")
			addFolderGroup(t, tn, est.folder, g, "admin")
			return u
		}},
		{"as a PAM member identity connecting through the account only", connector, func(t *testing.T, tn *harness.Tenant, est estate) *harness.Principal {
			i := tn.NewMachineIdentity(t)
			addProductIdentity(t, tn, i, "member")
			addAccountPrincipal(t, tn, est.account, i, "connector")
			return i
		}},
		{"as a PAM member user auditing the account only", allowed(opReadAccount), func(t *testing.T, tn *harness.Tenant, est estate) *harness.Principal {
			u := tn.NewUser(t)
			addProductUser(t, tn, u, "member")
			addAccountPrincipal(t, tn, est.account, u, "auditor")
			return u
		}},
	}

	for _, actor := range actors {
		t.Run(actor.name, func(t *testing.T) {
			t.Parallel()

			// Setup
			tn := h.NewTenant(t)
			est := newEstate(t, tn, actor.allow[opLaunch])
			p := actor.newActor(t, tn, est)

			for _, op := range operations {
				if actor.allow[op.claim] {
					t.Run("should allow it to "+op.claim, func(t *testing.T) {
						t.Parallel()

						// Action
						status, body, name := op.do(t, tn, est, p)

						// Assert
						require.Equalf(t, http.StatusOK, status, "%s", apierr.Body(body))
						if op.exists != nil {
							require.True(t, op.exists(t, tn, name))
						}
					})
					continue
				}
				t.Run("should refuse it to "+op.claim, func(t *testing.T) {
					t.Parallel()

					// Action
					status, body, name := op.do(t, tn, est, p)

					// Assert
					require.Equalf(t, http.StatusForbidden, status, "%s", apierr.Body(body))
					if op.exists != nil {
						require.False(t, op.exists(t, tn, name))
					}
				})
			}
		})
	}
}
