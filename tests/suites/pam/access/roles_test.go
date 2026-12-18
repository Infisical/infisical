package access_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/stretchr/testify/require"
)

func TestPamProductMembers_RefusedRoles(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	for _, role := range []string{"custom", "viewer", "no-access", "operator"} {
		t.Run("should refuse an identity the "+role+" product role and add nothing", func(t *testing.T) {
			t.Parallel()

			// Setup
			tn := h.NewTenant(t)
			i := tn.NewMachineIdentity(t)

			// Action
			res, err := tn.Admin.API.AddPamProductIdentityMemberWithBodyWithResponse(t.Context(), i.ID, "application/json",
				pam.JSONBody(t, map[string]any{"role": role}))

			// Assert
			require.NoErrorf(t, err, "%s", "adding with role "+role)
			pam.RequireStatus(t, http.StatusUnprocessableEntity, res)
			require.Contains(t, string(res.Body), "Expected 'admin' | 'member', received '"+role+"'")
			require.Empty(t, productRole(t, tn, i.ID))
		})
	}

	t.Run("should refuse a user the custom product role and add nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		u := tn.NewUser(t)

		// Action
		res, err := tn.Admin.API.AddPamProductUserMembersWithBodyWithResponse(t.Context(), "application/json",
			pam.JSONBody(t, map[string]any{"role": "custom", "userIds": []string{u.ID.String()}}))

		// Assert
		require.NoErrorf(t, err, "adding with role custom")
		pam.RequireStatus(t, http.StatusUnprocessableEntity, res)
		require.Empty(t, productRole(t, tn, u.ID))
	})

	t.Run("should refuse to move a group to the custom product role and keep its role", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := fixture.NewGroup(t, tn)
		addProductGroup(t, tn, g, "member")

		// Action
		res, err := tn.Admin.API.UpdatePamProductGroupMemberRoleWithBodyWithResponse(t.Context(), g.ID, "application/json",
			pam.JSONBody(t, map[string]any{"role": "custom"}))

		// Assert
		require.NoErrorf(t, err, "updating to role custom")
		pam.RequireStatus(t, http.StatusUnprocessableEntity, res)
		require.Equal(t, "member", productRole(t, tn, g.ID))
	})

	t.Run("should refuse a folder role PAM does not define and grant nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		est := newEstate(t, tn, false)
		i := tn.NewMachineIdentity(t)
		addProductIdentity(t, tn, i, "member")

		// Action
		res, err := tn.Admin.API.AddPamFolderIdentityMemberWithBodyWithResponse(t.Context(), est.folder.ID, i.ID, "application/json",
			pam.JSONBody(t, map[string]any{"role": "member"}))

		// Assert
		require.NoErrorf(t, err, "adding a folder member with role member")
		pam.RequireStatus(t, http.StatusUnprocessableEntity, res)
		require.Equal(t, http.StatusForbidden, reveal(t, i, est.account).status)
	})
}

func TestPamAccessCapabilities_Report(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	cases := []struct {
		name  string
		want  capabilities
		actor func(t *testing.T, tn *harness.Tenant, est estate) *harness.Principal
	}{
		{"should report a product admin identity with no folder role as a product admin only", capabilities{ProductAdmin: true, ViewAuditLogs: true},
			func(t *testing.T, tn *harness.Tenant, _ estate) *harness.Principal {
				i := tn.NewMachineIdentity(t)
				addProductIdentity(t, tn, i, "admin")
				return i
			}},
		{"should report nothing for a member with no folder role", capabilities{},
			func(t *testing.T, tn *harness.Tenant, _ estate) *harness.Principal {
				u := tn.NewUser(t)
				addProductUser(t, tn, u, "member")
				return u
			}},
		{"should report a folder admin as a resource admin who sees sessions and audit logs", capabilities{ResourceAdmin: true, ViewSessions: true, ViewAuditLogs: true},
			func(t *testing.T, tn *harness.Tenant, est estate) *harness.Principal {
				i := tn.NewMachineIdentity(t)
				addProductIdentity(t, tn, i, "member")
				addFolderPrincipal(t, tn, est.folder, i, "admin")
				return i
			}},
		{"should report an account auditor as seeing sessions and audit logs", capabilities{ViewSessions: true, ViewAuditLogs: true},
			func(t *testing.T, tn *harness.Tenant, est estate) *harness.Principal {
				u := tn.NewUser(t)
				addProductUser(t, tn, u, "member")
				addAccountPrincipal(t, tn, est.account, u, "auditor")
				return u
			}},
		{"should report nothing for a folder operator", capabilities{},
			func(t *testing.T, tn *harness.Tenant, est estate) *harness.Principal {
				i := tn.NewMachineIdentity(t)
				addProductIdentity(t, tn, i, "member")
				addFolderPrincipal(t, tn, est.folder, i, "operator")
				return i
			}},
		{"should report a user of a group administering a folder as a resource admin", capabilities{ResourceAdmin: true, ViewSessions: true, ViewAuditLogs: true},
			func(t *testing.T, tn *harness.Tenant, est estate) *harness.Principal {
				g, u := groupWithUser(t, tn)
				addProductGroup(t, tn, g, "member")
				addFolderGroup(t, tn, est.folder, g, "admin")
				return u
			}},
	}

	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			t.Parallel()

			// Setup
			tn := h.NewTenant(t)
			p := c.actor(t, tn, newEstate(t, tn, false))

			// Action
			got := capabilitiesOf(t, p)

			// Assert
			require.Equal(t, c.want, got)
		})
	}

	for _, kind := range []string{"user", "identity"} {
		t.Run("should refuse an organization admin "+kind+" outside PAM", func(t *testing.T) {
			t.Parallel()

			// Setup
			tn := h.NewTenant(t)
			var p *harness.Principal
			if kind == "user" {
				p = tn.NewUser(t, harness.OrgRole("admin"))
			} else {
				p = tn.NewMachineIdentity(t, harness.OrgRole("admin"))
			}

			// Action
			res, err := p.API.GetPamAccessCapabilitiesWithResponse(t.Context())

			// Assert
			require.NoErrorf(t, err, "reading capabilities")
			pam.RequireStatus(t, http.StatusForbidden, res)
			require.Equal(t, membershipMissing, res.JSON403.Error)
			require.Contains(t, res.JSON403.Message, "Please assign this "+kind+" to the project")
		})
	}
}
