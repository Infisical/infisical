package access_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/harness"
)

func TestPamAccess_Revocation(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should refuse a credential reveal right after the identity leaves the product", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		est := newEstate(t, tn, false)
		i := tn.NewMachineIdentity(t)
		addProductIdentity(t, tn, i, "member")
		addFolderPrincipal(t, tn, est.folder, i, "operator")
		requireAllowed(t, reveal(t, i, est.account))

		// Action
		res, err := tn.Admin.API.RemovePamProductIdentityMemberWithResponse(t.Context(), i.ID)

		// Assert
		requireStatus(t, http.StatusOK, res, err, "removing the identity")
		requireNotAccountMember(t, reveal(t, i, est.account))
	})

	t.Run("should refuse a credential reveal right after the identity's account role is removed", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		est := newEstate(t, tn, false)
		i := tn.NewMachineIdentity(t)
		addProductIdentity(t, tn, i, "member")
		addAccountPrincipal(t, tn, est.account, i, "operator")
		requireAllowed(t, reveal(t, i, est.account))

		// Action
		res, err := tn.Admin.API.RemovePamAccountIdentityMemberWithResponse(t.Context(), est.account.ID, i.ID)

		// Assert
		requireStatus(t, http.StatusOK, res, err, "removing the account role")
		requireNotAccountMember(t, reveal(t, i, est.account))
	})

	t.Run("should refuse a launch right after the user's folder role is removed", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		est := newEstate(t, tn, true)
		u := tn.NewUser(t)
		addProductUser(t, tn, u, "member")
		addFolderPrincipal(t, tn, est.folder, u, "connector")
		requireAllowed(t, launch(t, u, est.account))

		// Action
		res, err := tn.Admin.API.RemovePamFolderUserMemberWithResponse(t.Context(), est.folder.ID, u.ID)

		// Assert
		requireStatus(t, http.StatusOK, res, err, "removing the folder role")
		requireNotAccountMember(t, launch(t, u, est.account))
	})

	t.Run("should refuse a launch right after the user leaves the group that connects through the folder", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		est := newEstate(t, tn, true)
		g, u := groupWithUser(t, tn)
		addProductGroup(t, tn, g, "member")
		addFolderGroup(t, tn, est.folder, g, "connector")
		requireAllowed(t, launch(t, u, est.account))

		// Action
		g.RemoveUser(t, u)

		// Assert
		requireNotAccountMember(t, launch(t, u, est.account))
	})

	t.Run("should refuse a credential reveal right after the user's group leaves the product", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		est := newEstate(t, tn, false)
		g, u := groupWithUser(t, tn)
		addProductGroup(t, tn, g, "member")
		addFolderGroup(t, tn, est.folder, g, "operator")
		requireAllowed(t, reveal(t, u, est.account))

		// Action
		res, err := tn.Admin.API.RemovePamProductGroupMemberWithResponse(t.Context(), g.ID)

		// Assert
		requireStatus(t, http.StatusOK, res, err, "removing the group")
		requireNotAccountMember(t, reveal(t, u, est.account))
	})

	t.Run("should keep a user's own folder role when their group leaves the product", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		est := newEstate(t, tn, false)
		g, u := groupWithUser(t, tn)
		addProductGroup(t, tn, g, "member")
		addProductUser(t, tn, u, "member")
		addFolderPrincipal(t, tn, est.folder, u, "operator")

		// Action
		res, err := tn.Admin.API.RemovePamProductGroupMemberWithResponse(t.Context(), g.ID)

		// Assert
		requireStatus(t, http.StatusOK, res, err, "removing the group")
		requireAllowed(t, reveal(t, u, est.account))
	})
}
