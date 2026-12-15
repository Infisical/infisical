package access_test

import (
	"encoding/json"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/fakes/license"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/stretchr/testify/require"
)

func TestPamAccess_Plan(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	withoutPAM := license.Enterprise().Without(license.PAM)

	t.Run("should refuse the organization admin creating an account when the plan does not include it", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		est := newEstate(t, tn, false)
		tn.SetPlan(t, withoutPAM)
		name := "a-" + id.Short()
		user, password := est.target.NewRole(t)

		// Action
		res, err := tn.Admin.API.CreatePostgresPamAccountWithBodyWithResponse(t.Context(), "application/json",
			pam.JSONBody(t, pam.AccountBody(est.target, est.folder, est.tmpl, name, user, password)))

		// Assert
		requireAPIError(t, res, err, http.StatusBadRequest, "BadRequest", "PAM is not available on your current plan. Please upgrade to continue.")
		require.False(t, accountExists(t, tn, name))
	})

	reads := []struct {
		name string
		read func(t *testing.T, p *harness.Principal, est estate)
	}{
		{"read an existing account", func(t *testing.T, p *harness.Principal, est estate) {
			res, err := p.API.GetPamAccountWithResponse(t.Context(), est.account.ID)
			require.NoErrorf(t, err, "reading the account")
			pam.RequireStatus(t, http.StatusOK, res)
			var got struct {
				Account struct {
					Name string `json:"name"`
				} `json:"account"`
			}
			require.NoError(t, json.Unmarshal(res.Body, &got))
			require.Equal(t, est.account.Name, got.Account.Name)
		}},
		{"list existing accounts", func(t *testing.T, p *harness.Principal, est estate) {
			res, err := p.API.ListPamAccountsWithResponse(t.Context(), nil)
			require.NoErrorf(t, err, "listing accounts")
			pam.RequireStatus(t, http.StatusOK, res)
			require.Len(t, res.JSON200.Accounts, 1)
		}},
		{"reveal an existing account's credentials", func(t *testing.T, p *harness.Principal, est estate) {
			requireAllowed(t, reveal(t, p, est.account))
		}},
		{"list the product's members", func(t *testing.T, p *harness.Principal, _ estate) {
			res, err := p.API.ListPamProductIdentityMembersWithResponse(t.Context())
			require.NoErrorf(t, err, "listing identity members")
			pam.RequireStatus(t, http.StatusOK, res)
			require.Len(t, res.JSON200.Members, 1)
		}},
	}
	for _, r := range reads {
		t.Run("should let an operator "+r.name+" when the plan does not include it", func(t *testing.T) {
			t.Parallel()

			// Setup
			tn := h.NewTenant(t)
			est := newEstate(t, tn, false)
			op := tn.NewMachineIdentity(t)
			addProductIdentity(t, tn, op, "member")
			addFolderPrincipal(t, tn, est.folder, op, "operator")
			tn.SetPlan(t, withoutPAM)

			// Action + Assert
			r.read(t, op, est)
		})
	}
}
