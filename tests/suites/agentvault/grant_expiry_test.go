package agentvault_test

import (
	"bytes"
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/wait"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func newGrantService(t *testing.T, admin *harness.Principal, project *fixture.Project) uuid.UUID {
	t.Helper()
	// The service is read through Infisical only. No traffic is sent to its host.
	body := api.CreateAgentVaultServiceJSONRequestBody{ProjectId: &project.ID}
	var credential api.CreateAgentVaultServiceJSONBody_0_Credential
	require.NoError(t, credential.FromCreateAgentVaultServiceJSONBody0Credential2(
		api.CreateAgentVaultServiceJSONBody0Credential2{Type: api.CreateAgentVaultServiceJSONBody0Credential2TypePassthrough}))
	require.NoError(t, body.FromCreateAgentVaultServiceJSONBody0(api.CreateAgentVaultServiceJSONBody0{
		Name:        "runbook",
		Type:        api.CreateAgentVaultServiceJSONBody0TypeHttp,
		HostPattern: "runbook.example.test",
		Credential:  credential,
	}))
	res, err := admin.API.CreateAgentVaultServiceWithResponse(t.Context(), body)
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
	service, err := res.JSON200.Service.AsCreateAgentVaultService200JSONResponseBodyService0()
	require.NoError(t, err)
	require.Equal(t, "runbook.example.test", service.HostPattern)
	require.NotEqual(t, uuid.Nil, service.Id)
	return service.Id
}

func newGrantBundle(t *testing.T, admin *harness.Principal, project *fixture.Project) uuid.UUID {
	t.Helper()
	res, err := admin.API.CreateAgentVaultAccessBundleWithResponse(t.Context(),
		api.CreateAgentVaultAccessBundleJSONRequestBody{Name: "on-call", ProjectId: &project.ID})
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
	return res.JSON200.AccessBundle.Id
}

func listServiceGrants(t *testing.T, admin *harness.Principal, serviceID uuid.UUID) map[uuid.UUID]*time.Time {
	t.Helper()
	res, err := admin.API.ListAgentVaultServiceMembersWithResponse(t.Context(), serviceID, nil)
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
	require.Equal(t, float32(len(res.JSON200.Members)), res.JSON200.TotalCount)
	require.NotRegexp(t, `"expiresAt"\s*:\s*null`, string(res.Body))
	grants := make(map[uuid.UUID]*time.Time)
	for _, item := range res.JSON200.Members {
		grant, err := item.AsListAgentVaultServiceMembers200JSONResponseBodyMembers0()
		require.NoError(t, err)
		require.Equal(t, api.ListAgentVaultServiceMembers200JSONResponseBodyMembers0TypeUser, grant.Type)
		grants[grant.Id] = grant.ExpiresAt
	}
	require.Len(t, grants, len(res.JSON200.Members))
	return grants
}

func listBundleGrants(t *testing.T, admin *harness.Principal, bundleID uuid.UUID) map[uuid.UUID]*time.Time {
	t.Helper()
	res, err := admin.API.ListAgentVaultAccessBundleMembersWithResponse(t.Context(), bundleID, nil)
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
	require.Equal(t, float32(len(res.JSON200.Members)), res.JSON200.TotalCount)
	require.NotRegexp(t, `"expiresAt"\s*:\s*null`, string(res.Body))
	grants := make(map[uuid.UUID]*time.Time)
	for _, item := range res.JSON200.Members {
		grant, err := item.AsListAgentVaultAccessBundleMembers200JSONResponseBodyMembers0()
		require.NoError(t, err)
		require.Equal(t, api.ListAgentVaultAccessBundleMembers200JSONResponseBodyMembers0TypeUser, grant.Type)
		grants[grant.Id] = grant.ExpiresAt
	}
	require.Len(t, grants, len(res.JSON200.Members))
	return grants
}

func grantJSON(t *testing.T, body any) *bytes.Reader {
	t.Helper()
	raw, err := json.Marshal(body)
	require.NoError(t, err)
	return bytes.NewReader(raw)
}

func TestAgentVaultServiceGrant_Expiry(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should allow service access and list a deadline for a custom duration", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		project := fixture.NewProject(t, tn, fixture.WithProjectType("agent-vault"))
		serviceID := newGrantService(t, tn.Admin, project)
		member := project.NewUser(t)

		// Action
		res, err := tn.Admin.API.AddTemporaryAgentVaultServiceMembersWithResponse(t.Context(), serviceID,
			api.AddTemporaryAgentVaultServiceMembersJSONRequestBody{UserIds: &[]uuid.UUID{member.ID}, Expiry: "90m"})

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		require.Len(t, res.JSON200.Members, 1)
		created, err := res.JSON200.Members[0].AsAddTemporaryAgentVaultServiceMembers200JSONResponseBodyMembers0()
		require.NoError(t, err)
		require.Equal(t, member.ID, created.Id)
		require.WithinDuration(t, created.GrantedAt.Add(90*time.Minute), created.ExpiresAt, 30*time.Second)
		require.Equal(t, map[uuid.UUID]*time.Time{member.ID: &created.ExpiresAt}, listServiceGrants(t, tn.Admin, serviceID))
		visible, err := member.API.GetAgentVaultServiceWithResponse(t.Context(), serviceID)
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, visible.StatusCode(), visible.Body)
	})

	t.Run("should skip a temporary grant when the service member already has permanent access", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		project := fixture.NewProject(t, tn, fixture.WithProjectType("agent-vault"))
		serviceID := newGrantService(t, tn.Admin, project)
		member := project.NewUser(t)
		// The original operation ignores unknown fields, even a valid duration.
		body := grantJSON(t, map[string]any{"userIds": []uuid.UUID{member.ID}, "expiry": "90m"})
		permanent, err := tn.Admin.API.AddAgentVaultServiceMembersWithBodyWithResponse(t.Context(), serviceID,
			"application/json", body)
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, permanent.StatusCode(), permanent.Body)
		require.Len(t, permanent.JSON200.Members, 1)
		require.NotContains(t, string(permanent.Body), "expiresAt")

		// Action
		res, err := tn.Admin.API.AddTemporaryAgentVaultServiceMembersWithResponse(t.Context(), serviceID,
			api.AddTemporaryAgentVaultServiceMembersJSONRequestBody{UserIds: &[]uuid.UUID{member.ID}, Expiry: "15m"})

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		require.Empty(t, res.JSON200.Members)
		require.Len(t, res.JSON200.Skipped, 1)
		require.Equal(t, map[uuid.UUID]*time.Time{member.ID: nil}, listServiceGrants(t, tn.Admin, serviceID))
	})

	t.Run("should refuse a temporary service grant without a duration and leave the list empty", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		project := fixture.NewProject(t, tn, fixture.WithProjectType("agent-vault"))
		serviceID := newGrantService(t, tn.Admin, project)
		member := project.NewUser(t)
		body := grantJSON(t, api.AddAgentVaultServiceMembersJSONRequestBody{UserIds: &[]uuid.UUID{member.ID}})

		// Action
		res, err := tn.Admin.API.AddTemporaryAgentVaultServiceMembersWithBodyWithResponse(t.Context(), serviceID,
			"application/json", body)

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusUnprocessableEntity, res.StatusCode(), res.Body)
		require.Contains(t, string(res.Body), "expiry")
		require.Empty(t, listServiceGrants(t, tn.Admin, serviceID))
	})

	t.Run("should refuse a member granting service access and leave the list empty", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		project := fixture.NewProject(t, tn, fixture.WithProjectType("agent-vault"))
		serviceID := newGrantService(t, tn.Admin, project)
		member := project.NewUser(t)

		// Action
		res, err := member.API.AddTemporaryAgentVaultServiceMembersWithResponse(t.Context(), serviceID,
			api.AddTemporaryAgentVaultServiceMembersJSONRequestBody{UserIds: &[]uuid.UUID{member.ID}, Expiry: "90m"})

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusForbidden, res.StatusCode(), res.Body)
		require.Empty(t, listServiceGrants(t, tn.Admin, serviceID))
	})

	t.Run("should lose access after expiry and regain it after a new grant", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		project := fixture.NewProject(t, tn, fixture.WithProjectType("agent-vault"))
		serviceID := newGrantService(t, tn.Admin, project)
		member := project.NewUser(t)
		body := api.AddTemporaryAgentVaultServiceMembersJSONRequestBody{UserIds: &[]uuid.UUID{member.ID}, Expiry: "250ms"}
		created, err := tn.Admin.API.AddTemporaryAgentVaultServiceMembersWithResponse(t.Context(), serviceID, body)
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, created.StatusCode(), created.Body)
		require.Len(t, created.JSON200.Members, 1)
		wait.Until(t, "the expired grant to leave the service member list", func() bool {
			return len(listServiceGrants(t, tn.Admin, serviceID)) == 0
		})

		// Action
		expired, err := member.API.GetAgentVaultServiceWithResponse(t.Context(), serviceID)

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusNotFound, expired.StatusCode(), expired.Body)
		regranted, err := tn.Admin.API.AddAgentVaultServiceMembersWithResponse(t.Context(), serviceID,
			api.AddAgentVaultServiceMembersJSONRequestBody{UserIds: &[]uuid.UUID{member.ID}})
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, regranted.StatusCode(), regranted.Body)
		require.Len(t, regranted.JSON200.Members, 1)
		require.NotContains(t, string(regranted.Body), "expiresAt")
		restored, err := member.API.GetAgentVaultServiceWithResponse(t.Context(), serviceID)
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, restored.StatusCode(), restored.Body)
	})
}

func TestAgentVaultAccessBundleGrant_Expiry(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should list the new member's deadline and keep the bundle creator's permanent grant", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		project := fixture.NewProject(t, tn, fixture.WithProjectType("agent-vault"))
		bundleID := newGrantBundle(t, tn.Admin, project)
		member := project.NewUser(t)

		// Action
		res, err := tn.Admin.API.AddTemporaryAgentVaultAccessBundleMembersWithResponse(t.Context(), bundleID,
			api.AddTemporaryAgentVaultAccessBundleMembersJSONRequestBody{UserIds: &[]uuid.UUID{member.ID}, Expiry: "90m"})

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		require.Len(t, res.JSON200.Members, 1)
		created, err := res.JSON200.Members[0].AsAddTemporaryAgentVaultAccessBundleMembers200JSONResponseBodyMembers0()
		require.NoError(t, err)
		require.Equal(t, member.ID, created.Id)
		require.WithinDuration(t, created.GrantedAt.Add(90*time.Minute), created.ExpiresAt, 30*time.Second)
		require.Equal(t, map[uuid.UUID]*time.Time{tn.Admin.ID: nil, member.ID: &created.ExpiresAt}, listBundleGrants(t, tn.Admin, bundleID))
	})

	t.Run("should stop a machine identity starting new sessions after its bundle grant expires", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		project := fixture.NewProject(t, tn, fixture.WithProjectType("agent-vault"))
		bundleID := newGrantBundle(t, tn.Admin, project)
		agent := project.NewMachineIdentity(t, fixture.WithRoles("member"))
		ids := []uuid.UUID{agent.ID}
		granted, err := tn.Admin.API.AddTemporaryAgentVaultAccessBundleMembersWithResponse(t.Context(), bundleID,
			api.AddTemporaryAgentVaultAccessBundleMembersJSONRequestBody{MachineIdentityIds: &ids, Expiry: "5s"})
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, granted.StatusCode(), granted.Body)
		request := api.CreateAgentVaultSessionJSONRequestBody{ProjectId: &project.ID, AccessBundle: new("on-call"), Ttl: new("15m")}
		first, err := agent.API.CreateAgentVaultSessionWithResponse(t.Context(), request)
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, first.StatusCode(), first.Body)
		wait.Until(t, "only the permanent bundle creator to remain", func() bool {
			list, err := tn.Admin.API.ListAgentVaultAccessBundleMembersWithResponse(t.Context(), bundleID, nil)
			require.NoError(t, err)
			requireStatus(t, http.StatusOK, list.StatusCode(), list.Body)
			return list.JSON200.TotalCount == 1
		})

		// Action
		denied, err := agent.API.CreateAgentVaultSessionWithResponse(t.Context(), request)

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusBadRequest, denied.StatusCode(), denied.Body)
		require.Equal(t, map[uuid.UUID]*time.Time{tn.Admin.ID: nil}, listBundleGrants(t, tn.Admin, bundleID))
	})

	t.Run("should let an admin revoke a stored expired grant without removing permanent members", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		project := fixture.NewProject(t, tn, fixture.WithProjectType("agent-vault"))
		bundleID := newGrantBundle(t, tn.Admin, project)
		member := project.NewUser(t)
		ids := []uuid.UUID{member.ID}
		granted, err := tn.Admin.API.AddTemporaryAgentVaultAccessBundleMembersWithResponse(t.Context(), bundleID,
			api.AddTemporaryAgentVaultAccessBundleMembersJSONRequestBody{UserIds: &ids, Expiry: "250ms"})
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, granted.StatusCode(), granted.Body)
		wait.Until(t, "the temporary bundle grant to expire", func() bool {
			return len(listBundleGrants(t, tn.Admin, bundleID)) == 1
		})

		// Action
		removed, err := tn.Admin.API.RevokeAgentVaultAccessBundleMembersWithResponse(t.Context(), bundleID,
			api.RevokeAgentVaultAccessBundleMembersJSONRequestBody{UserIds: &ids})

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, removed.StatusCode(), removed.Body)
		require.Len(t, removed.JSON200.Members, 1)
		require.Empty(t, removed.JSON200.Skipped)
		require.Equal(t, map[uuid.UUID]*time.Time{tn.Admin.ID: nil}, listBundleGrants(t, tn.Admin, bundleID))
	})

	t.Run("should keep ignoring an extra expiry field on the permanent bundle route", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		project := fixture.NewProject(t, tn, fixture.WithProjectType("agent-vault"))
		bundleID := newGrantBundle(t, tn.Admin, project)
		member := project.NewUser(t)
		body := grantJSON(t, map[string]any{"userIds": []uuid.UUID{member.ID}, "expiry": "tomorrow"})

		// Action
		res, err := tn.Admin.API.AddAgentVaultAccessBundleMembersWithBodyWithResponse(t.Context(), bundleID,
			"application/json", body)

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		require.Len(t, res.JSON200.Members, 1)
		require.NotContains(t, string(res.Body), "expiresAt")
		created, err := res.JSON200.Members[0].AsAddAgentVaultAccessBundleMembers200JSONResponseBodyMembers0()
		require.NoError(t, err)
		require.Equal(t, member.ID, created.Id)
		require.Equal(t, map[uuid.UUID]*time.Time{tn.Admin.ID: nil, member.ID: nil}, listBundleGrants(t, tn.Admin, bundleID))
	})

	t.Run("should refuse a temporary bundle grant without a duration and leave existing grants unchanged", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		project := fixture.NewProject(t, tn, fixture.WithProjectType("agent-vault"))
		bundleID := newGrantBundle(t, tn.Admin, project)
		member := project.NewUser(t)
		before := listBundleGrants(t, tn.Admin, bundleID)
		body := grantJSON(t, api.AddAgentVaultAccessBundleMembersJSONRequestBody{UserIds: &[]uuid.UUID{member.ID}})

		// Action
		res, err := tn.Admin.API.AddTemporaryAgentVaultAccessBundleMembersWithBodyWithResponse(t.Context(), bundleID,
			"application/json", body)

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusUnprocessableEntity, res.StatusCode(), res.Body)
		require.Contains(t, string(res.Body), "expiry")
		require.Equal(t, before, listBundleGrants(t, tn.Admin, bundleID))
	})

	t.Run("should refuse an invalid duration without changing existing grants", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		project := fixture.NewProject(t, tn, fixture.WithProjectType("agent-vault"))
		bundleID := newGrantBundle(t, tn.Admin, project)
		member := project.NewUser(t)
		before := listBundleGrants(t, tn.Admin, bundleID)

		// Action
		res, err := tn.Admin.API.AddTemporaryAgentVaultAccessBundleMembersWithResponse(t.Context(), bundleID,
			api.AddTemporaryAgentVaultAccessBundleMembersJSONRequestBody{UserIds: &[]uuid.UUID{member.ID}, Expiry: "tomorrow"})

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusBadRequest, res.StatusCode(), res.Body)
		require.Contains(t, apierr.Message(res.Body), "expiry")
		require.Equal(t, before, listBundleGrants(t, tn.Admin, bundleID))
	})
}
