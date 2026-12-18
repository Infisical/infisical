package access_test

import (
	"net/http"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/Infisical/infisical/tests/internal/spec"
	"github.com/Infisical/infisical/tests/internal/wait"
	"github.com/stretchr/testify/require"
)

func TestPamAccess_ProductRoleChange(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should refuse folder creation once a demoted product admin's cached grants expire", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, "product grants are served from ActorGrantsCache for up to 10s by design")

		// Setup
		tn := h.NewTenant(t)
		i := tn.NewMachineIdentity(t)
		addProductIdentity(t, tn, i, "admin")
		first, err := i.API.CreatePamFolderWithResponse(t.Context(), api.CreatePamFolderJSONRequestBody{Name: "f-" + id.Short()})
		require.NoErrorf(t, err, "creating a folder as admin")
		pam.RequireStatus(t, http.StatusOK, first)
		demoted, err := tn.Admin.API.UpdatePamProductIdentityMemberRoleWithResponse(t.Context(), i.ID,
			api.UpdatePamProductIdentityMemberRoleJSONRequestBody{Role: "member"})
		require.NoErrorf(t, err, "demoting the identity")
		pam.RequireStatus(t, http.StatusOK, demoted)
		// Action + Assert
		var res *api.CreatePamFolderResponse
		var name string
		wait.Until(t, "the demotion refusing a folder creation", func() bool {
			name = "f-" + id.Short()
			res, err = i.API.CreatePamFolderWithResponse(t.Context(), api.CreatePamFolderJSONRequestBody{Name: name})
			return err == nil && res.StatusCode() == http.StatusForbidden
		}, wait.Interval(time.Second))
		requireAPIError(t, res, err, http.StatusForbidden, "ForbiddenError", notProductAdmin)
		require.False(t, folderExists(t, tn, name))
	})

	t.Run("should refuse listing the product's members once a removed identity's cached grants expire", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, "product grants are served from ActorGrantsCache for up to 10s by design")

		// Setup
		tn := h.NewTenant(t)
		i := tn.NewMachineIdentity(t)
		addProductIdentity(t, tn, i, "member")
		before, err := i.API.ListPamProductMembersWithResponse(t.Context())
		require.NoErrorf(t, err, "listing members as a member")
		pam.RequireStatus(t, http.StatusOK, before)
		removed, err := tn.Admin.API.RemovePamProductIdentityMemberWithResponse(t.Context(), i.ID)
		require.NoErrorf(t, err, "removing the identity")
		pam.RequireStatus(t, http.StatusOK, removed)
		// Action + Assert
		var res *api.ListPamProductMembersResponse
		wait.Until(t, "the removal reaching the identity", func() bool {
			res, err = i.API.ListPamProductMembersWithResponse(t.Context())
			return err == nil && res.StatusCode() == http.StatusForbidden
		})
		require.Equal(t, membershipMissing, res.JSON403.Error)
	})
}
