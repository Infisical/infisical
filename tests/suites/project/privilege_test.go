package project_test

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func privilegeBody(t *testing.T, v any) *bytes.Reader {
	t.Helper()
	raw, err := json.Marshal(v)
	require.NoError(t, err)
	return bytes.NewReader(raw)
}

var readSecretsRule = []map[string]any{{"subject": "secrets", "action": []string{"read"}}}

// The deprecated v1 routes take one action per rule.
var readSecretsRuleV1 = []map[string]any{{"subject": "secrets", "action": "read"}}

func listIdentityPrivileges(t *testing.T, tn *harness.Tenant, proj *fixture.Project, identityID uuid.UUID) *api.ListIdentityProjectAdditionalPrivilegesResponse {
	t.Helper()
	res, err := tn.Admin.API.ListIdentityProjectAdditionalPrivilegesWithResponse(t.Context(),
		&api.ListIdentityProjectAdditionalPrivilegesParams{IdentityId: identityID.String(), ProjectId: proj.ID})
	require.NoError(t, err)
	return res
}

func TestProjectAdditionalPrivilege_Create(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should refuse an identity's additional privilege and store none when the project has them turned off", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		identity := proj.NewMachineIdentity(t, fixture.WithRoles("member"))

		// Action
		res, err := tn.Admin.API.CreateIdentityProjectAdditionalPrivilegeWithBodyWithResponse(t.Context(), "application/json",
			privilegeBody(t, map[string]any{
				"identityId":  identity.ID.String(),
				"projectId":   proj.ID,
				"permissions": readSecretsRule,
				"type":        map[string]any{"isTemporary": false},
			}))

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusBadRequest, res.StatusCode(), "creating the privilege: %s", apierr.Body(res.Body))
		require.Equal(t, fmt.Sprintf(
			"Additional privileges are not available for project '%s'. Use project roles or folder access controls instead.",
			proj.Name), apierr.Message(res.Body))
		listed := listIdentityPrivileges(t, tn, proj, identity.ID)
		require.NotNilf(t, listed.JSON200, "listing privileges returned %d: %s", listed.StatusCode(), apierr.Body(listed.Body))
		require.Empty(t, listed.JSON200.Privileges)
	})

	t.Run("should refuse the deprecated identity route with 401 when the request names no permissions", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		identity := proj.NewMachineIdentity(t, fixture.WithRoles("member"))

		// Action
		res, err := tn.Admin.API.CreateIdentityProjectPermanentPrivilegeV1WithBodyWithResponse(t.Context(), "application/json",
			privilegeBody(t, map[string]any{"identityId": identity.ID.String(), "projectSlug": proj.Slug}))

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusUnauthorized, res.StatusCode())
		require.Equal(t, "Permission or privilegePermission must be provided", apierr.Message(res.Body))
	})

	t.Run("should answer not found on the deprecated identity route for another org's project slug", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		other := fixture.NewProject(t, h.NewTenant(t), fixture.WithProjectType("secret-manager"))
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		identity := proj.NewMachineIdentity(t, fixture.WithRoles("member"))

		// Action
		res, err := tn.Admin.API.CreateIdentityProjectPermanentPrivilegeV1WithBodyWithResponse(t.Context(), "application/json",
			privilegeBody(t, map[string]any{
				"identityId":  identity.ID.String(),
				"projectSlug": other.Slug,
				"permissions": readSecretsRuleV1,
			}))

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusNotFound, res.StatusCode())
		require.Equal(t, fmt.Sprintf("Project with slug %s not found", other.Slug), apierr.Message(res.Body))
	})

	t.Run("should answer not found for a user privilege named by another org's project membership", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		otherTenant := h.NewTenant(t)
		other := fixture.NewProject(t, otherTenant, fixture.WithProjectType("secret-manager"))
		membership, err := otherTenant.Admin.API.GetProjectMembershipByUserIdWithResponse(t.Context(),
			uuid.MustParse(other.ID), otherTenant.Admin.ID)
		require.NoError(t, err)
		require.NotNilf(t, membership.JSON200, "reading the membership returned %d: %s",
			membership.StatusCode(), apierr.Body(membership.Body))
		membershipID := membership.JSON200.Membership.Id.String()

		// Action
		res, err := tn.Admin.API.CreateUserProjectAdditionalPrivilegeWithBodyWithResponse(t.Context(), "application/json",
			privilegeBody(t, map[string]any{
				"projectMembershipId": membershipID,
				"permissions":         readSecretsRule,
				"type":                map[string]any{"isTemporary": false},
			}))

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusNotFound, res.StatusCode())
		require.Equal(t, fmt.Sprintf("Membership with id %s not found", membershipID), apierr.Message(res.Body))
	})
}

func TestProjectAdditionalPrivilege_Read(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should list no privileges for an identity in the project that holds none", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		identity := proj.NewMachineIdentity(t, fixture.WithRoles("member"))

		// Action
		res := listIdentityPrivileges(t, tn, proj, identity.ID)

		// Assert
		require.NotNilf(t, res.JSON200, "listing privileges returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.Empty(t, res.JSON200.Privileges)
	})

	t.Run("should refuse listing the privileges of an identity that isn't a project member", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		elsewhere := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		identity := elsewhere.NewMachineIdentity(t, fixture.WithRoles("member"))

		// Action
		res := listIdentityPrivileges(t, tn, proj, identity.ID)

		// Assert
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, "Actor doesn't have membership", apierr.Message(res.Body))
	})

	t.Run("should answer not found for a privilege id that doesn't exist", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		missing := uuid.NewString()

		// Action
		res, err := tn.Admin.API.GetIdentityProjectAdditionalPrivilegeWithResponse(t.Context(), missing)

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusNotFound, res.StatusCode())
		require.Equal(t, fmt.Sprintf("Privilege with id %s not found", missing), apierr.Message(res.Body))
	})
}
