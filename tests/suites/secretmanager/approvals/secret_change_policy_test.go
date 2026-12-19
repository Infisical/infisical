package approvals_test

import (
	"encoding/json"
	"net/http"
	"slices"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/license"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/secretmanager"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/spec"
	"github.com/Infisical/infisical/tests/internal/wait"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestSecretApprovalPolicy_Enforce(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should hold a write to the protected path as an open request and leave the secret unwritten", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj := fixture.NewProject(t, h.NewTenant(t), fixture.WithProjectType("secret-manager"))
		committer := proj.NewUser(t, fixture.WithPrincipalName("committer"))
		reviewer := proj.NewUser(t, fixture.WithPrincipalName("reviewer"))
		newPolicy(t, proj, []policyMember{userMember(reviewer)})

		// Action
		res := createSecret(t, committer, proj, "API_KEY", "value")

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "writing returned %s", res.Body)
		held := heldRequest(t, proj, res.Body)
		require.Equal(t, "open", held.Status)
		require.Equal(t, []change{{Op: "create", Key: "API_KEY"}}, held.Changes)
		require.Empty(t, secretmanager.ListSecrets(t, proj, "dev"))
	})

	t.Run("should write directly when the path is outside the policy", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj := fixture.NewProject(t, h.NewTenant(t), fixture.WithProjectType("secret-manager"))
		committer := proj.NewUser(t, fixture.WithPrincipalName("committer"))
		reviewer := proj.NewUser(t, fixture.WithPrincipalName("reviewer"))
		secretmanager.CreateFolder(t, proj, "dev", "/guarded")
		newPolicy(t, proj, []policyMember{userMember(reviewer)}, func(b *api.CreateSecretApprovalPolicyJSONRequestBody) {
			b.SecretPath = "/guarded"
		})

		// Action
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "value", secretmanager.As(committer))

		// Assert
		require.Equal(t, "value", secretmanager.GetSecret(t, proj, "dev", "API_KEY").Value)
		require.Zero(t, openRequestCount(t, proj))
	})

	t.Run("should hold a write in a nested folder that a glob policy matches", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj := fixture.NewProject(t, h.NewTenant(t), fixture.WithProjectType("secret-manager"))
		committer := proj.NewUser(t, fixture.WithPrincipalName("committer"))
		reviewer := proj.NewUser(t, fixture.WithPrincipalName("reviewer"))
		secretmanager.CreateFolder(t, proj, "dev", "/app/api")
		newPolicy(t, proj, []policyMember{userMember(reviewer)}, func(b *api.CreateSecretApprovalPolicyJSONRequestBody) {
			b.SecretPath = "/app/*"
		})

		// Action
		res, err := committer.API.CreateSecretV4WithResponse(t.Context(), "API_KEY", api.CreateSecretV4JSONRequestBody{
			ProjectId: proj.ID, Environment: "dev", SecretPath: new("/app/api"), SecretValue: "value",
		})

		// Assert
		require.NoError(t, err)
		require.Equal(t, []change{{Op: "create", Key: "API_KEY"}}, heldRequest(t, proj, res.Body).Changes)
	})

	t.Run("should hold a write to the protected folder when its path is sent without the leading slash or with extra slashes", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj := fixture.NewProject(t, h.NewTenant(t), fixture.WithProjectType("secret-manager"))
		committer := proj.NewUser(t, fixture.WithPrincipalName("committer"))
		reviewer := proj.NewUser(t, fixture.WithPrincipalName("reviewer"))
		secretmanager.CreateFolder(t, proj, "dev", "/guarded")
		newPolicy(t, proj, []policyMember{userMember(reviewer)}, func(b *api.CreateSecretApprovalPolicyJSONRequestBody) {
			b.SecretPath = "/guarded"
		})
		spellings := map[string]string{"NO_LEADING_SLASH": "guarded", "DOUBLE_SLASH": "//guarded", "EXTRA_TRAILING": "/guarded//"}

		for key, secretPath := range spellings {
			// Action
			res, err := committer.API.CreateSecretV4WithResponse(t.Context(), key, api.CreateSecretV4JSONRequestBody{
				ProjectId: proj.ID, Environment: "dev", SecretPath: new(secretPath), SecretValue: "value",
			})

			// Assert
			require.NoError(t, err)
			require.Equalf(t, []change{{Op: "create", Key: key}}, heldRequest(t, proj, res.Body).Changes, "path %q", secretPath)
		}
		require.Empty(t, secretmanager.ListSecrets(t, proj, "dev", secretmanager.WithPath("/guarded")))
	})

	t.Run("should hold a batch update whose entries name the protected folder as a request on that folder", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj := fixture.NewProject(t, h.NewTenant(t), fixture.WithProjectType("secret-manager"))
		committer := proj.NewUser(t, fixture.WithPrincipalName("committer"))
		reviewer := proj.NewUser(t, fixture.WithPrincipalName("reviewer"))
		secretmanager.CreateFolder(t, proj, "dev", "/guarded")
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "old", secretmanager.WithPath("/guarded"))
		newPolicy(t, proj, []policyMember{userMember(reviewer)}, func(b *api.CreateSecretApprovalPolicyJSONRequestBody) {
			b.SecretPath = "/guarded"
		})
		body := api.UpdateManySecretsV4JSONRequestBody{ProjectId: proj.ID, Environment: "dev", SecretPath: new("/")}
		body.Secrets = slices.Grow(body.Secrets, 1)[:1]
		body.Secrets[0].SecretKey, body.Secrets[0].SecretValue = "API_KEY", new("new")
		body.Secrets[0].SecretPath = new("/guarded")

		// Action
		res, err := committer.API.UpdateManySecretsV4WithResponse(t.Context(), body)

		// Assert
		require.NoError(t, err)
		require.Equal(t, []change{{Op: "update", Key: "API_KEY"}}, heldRequest(t, proj, res.Body).Changes)
		require.Equal(t, "old", secretmanager.GetSecret(t, proj, "dev", "API_KEY", secretmanager.WithPath("/guarded")).Value)
	})

	t.Run("should keep a rename in a batch update held on the protected folder named by its entries", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj := fixture.NewProject(t, h.NewTenant(t), fixture.WithProjectType("secret-manager"))
		committer := proj.NewUser(t, fixture.WithPrincipalName("committer"))
		reviewer := proj.NewUser(t, fixture.WithPrincipalName("reviewer"))
		secretmanager.CreateFolder(t, proj, "dev", "/guarded")
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "old", secretmanager.WithPath("/guarded"))
		newPolicy(t, proj, []policyMember{userMember(reviewer)}, func(b *api.CreateSecretApprovalPolicyJSONRequestBody) {
			b.SecretPath = "/guarded"
		})
		body := api.UpdateManySecretsV4JSONRequestBody{ProjectId: proj.ID, Environment: "dev", SecretPath: new("/")}
		body.Secrets = slices.Grow(body.Secrets, 1)[:1]
		body.Secrets[0].SecretKey, body.Secrets[0].NewSecretName = "API_KEY", new("RENAMED_KEY")
		body.Secrets[0].SecretPath = new("/guarded")
		res, err := committer.API.UpdateManySecretsV4WithResponse(t.Context(), body)
		require.NoError(t, err)
		held := heldRequest(t, proj, res.Body)
		approve(t, reviewer, held.ID)

		// Action
		merge(t, committer, held.ID)

		// Assert
		require.Equal(t, "old", secretmanager.GetSecret(t, proj, "dev", "RENAMED_KEY", secretmanager.WithPath("/guarded")).Value)
	})

	t.Run("should refuse a held rename from a user who can edit only the new name", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj := fixture.NewProject(t, h.NewTenant(t), fixture.WithProjectType("secret-manager"))
		proj.NewRole(t, "renamer", fixture.Permission{
			Subject:    "secrets",
			Action:     []string{"describeSecret", "readValue", "create", "edit"},
			Conditions: map[string]any{"secretName": map[string]any{"$eq": "RENAMED_KEY"}},
		})
		committer := proj.NewUser(t, fixture.WithPrincipalName("committer"), fixture.WithRoles("renamer"))
		reviewer := proj.NewUser(t, fixture.WithPrincipalName("reviewer"))
		secretmanager.CreateFolder(t, proj, "dev", "/guarded")
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "old", secretmanager.WithPath("/guarded"))
		newPolicy(t, proj, []policyMember{userMember(reviewer)}, func(b *api.CreateSecretApprovalPolicyJSONRequestBody) {
			b.SecretPath = "/guarded"
		})
		body := api.UpdateManySecretsV4JSONRequestBody{ProjectId: proj.ID, Environment: "dev", SecretPath: new("/guarded")}
		body.Secrets = slices.Grow(body.Secrets, 1)[:1]
		body.Secrets[0].SecretKey, body.Secrets[0].NewSecretName = "API_KEY", new("RENAMED_KEY")

		// Action
		res, err := committer.API.UpdateManySecretsV4WithResponse(t.Context(), body)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusForbidden, res.StatusCode(), "batch returned %s", apierr.Body(res.Body))
		require.Zero(t, openRequestCount(t, proj))
	})

	t.Run("should refuse a batch update that mixes the protected folder with another folder and change nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj := fixture.NewProject(t, h.NewTenant(t), fixture.WithProjectType("secret-manager"))
		committer := proj.NewUser(t, fixture.WithPrincipalName("committer"))
		reviewer := proj.NewUser(t, fixture.WithPrincipalName("reviewer"))
		secretmanager.CreateFolder(t, proj, "dev", "/guarded")
		secretmanager.CreateSecret(t, proj, "dev", "GUARDED_KEY", "old", secretmanager.WithPath("/guarded"))
		secretmanager.CreateSecret(t, proj, "dev", "OPEN_KEY", "old")
		newPolicy(t, proj, []policyMember{userMember(reviewer)}, func(b *api.CreateSecretApprovalPolicyJSONRequestBody) {
			b.SecretPath = "/guarded"
		})
		body := api.UpdateManySecretsV4JSONRequestBody{ProjectId: proj.ID, Environment: "dev", SecretPath: new("/")}
		body.Secrets = slices.Grow(body.Secrets, 2)[:2]
		body.Secrets[0].SecretKey, body.Secrets[0].SecretValue = "GUARDED_KEY", new("new")
		body.Secrets[0].SecretPath = new("/guarded")
		body.Secrets[1].SecretKey, body.Secrets[1].SecretValue = "OPEN_KEY", new("new")

		// Action
		res, err := committer.API.UpdateManySecretsV4WithResponse(t.Context(), body)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusBadRequest, res.StatusCode(), "batch returned %s", apierr.Body(res.Body))
		require.Contains(t, res.JSON400.Message, "Secrets in '/guarded' need approval under change policy")
		require.Equal(t, "old", secretmanager.GetSecret(t, proj, "dev", "GUARDED_KEY", secretmanager.WithPath("/guarded")).Value)
		require.Equal(t, "old", secretmanager.GetSecret(t, proj, "dev", "OPEN_KEY").Value)
		require.Zero(t, openRequestCount(t, proj))
	})

	t.Run("should refuse a mixed batch from a user outside the project without revealing the policy", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		reviewer := proj.NewUser(t, fixture.WithPrincipalName("reviewer"))
		outsider := tn.NewUser(t, harness.WithName("outsider"))
		secretmanager.CreateFolder(t, proj, "dev", "/guarded")
		newPolicy(t, proj, []policyMember{userMember(reviewer)}, func(b *api.CreateSecretApprovalPolicyJSONRequestBody) {
			b.SecretPath = "/guarded"
		})
		body := api.UpdateManySecretsV4JSONRequestBody{ProjectId: proj.ID, Environment: "dev", SecretPath: new("/")}
		body.Secrets = slices.Grow(body.Secrets, 2)[:2]
		body.Secrets[0].SecretKey, body.Secrets[0].SecretValue = "GUARDED_KEY", new("new")
		body.Secrets[0].SecretPath = new("/guarded")
		body.Secrets[1].SecretKey, body.Secrets[1].SecretValue = "OPEN_KEY", new("new")

		// Action
		res, err := outsider.API.UpdateManySecretsV4WithResponse(t.Context(), body)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusForbidden, res.StatusCode(), "batch returned %s", apierr.Body(res.Body))
		require.NotContains(t, string(res.Body), "change policy")
		require.NotContains(t, string(res.Body), "/guarded")
	})

	t.Run("should govern a path with its exact policy over a glob that also matches", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj := fixture.NewProject(t, h.NewTenant(t), fixture.WithProjectType("secret-manager"))
		reviewer := proj.NewUser(t, fixture.WithPrincipalName("reviewer"))
		secretmanager.CreateFolder(t, proj, "dev", "/app/api")
		newPolicy(t, proj, []policyMember{userMember(reviewer)}, func(b *api.CreateSecretApprovalPolicyJSONRequestBody) {
			b.SecretPath = "/app/*"
		})

		// Action
		exact := newPolicy(t, proj, []policyMember{userMember(reviewer)}, func(b *api.CreateSecretApprovalPolicyJSONRequestBody) {
			b.SecretPath = "/app/api"
		})

		// Assert
		governing := policyAt(t, proj, "dev", "/app/api")
		require.NotNil(t, governing)
		require.Equal(t, exact, *governing)
	})

	t.Run("should hold a write when the approver is a group in the project", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		committer := proj.NewUser(t, fixture.WithPrincipalName("committer"))
		reviewers := fixture.NewGroup(t, tn)
		reviewers.AddUser(t, tn.NewUser(t, harness.WithName("reviewer")))
		proj.GrantGroup(t, reviewers)
		newPolicy(t, proj, []policyMember{groupMember(reviewers)})

		// Action
		res := createSecret(t, committer, proj, "API_KEY", "value")

		// Assert
		require.Equal(t, []change{{Op: "create", Key: "API_KEY"}}, heldRequest(t, proj, res.Body).Changes)
		require.Empty(t, secretmanager.ListSecrets(t, proj, "dev"))
	})

	t.Run("should hold a replication into the protected path as an open request", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj := fixture.NewProject(t, h.NewTenant(t), fixture.WithProjectType("secret-manager"))
		reviewer := proj.NewUser(t, fixture.WithPrincipalName("reviewer"))
		secretmanager.CreateSecret(t, proj, "prod", "API_KEY", "value")
		newPolicy(t, proj, []policyMember{userMember(reviewer)})

		// Action
		secretmanager.CreateImport(t, proj, "dev", secretmanager.Location{Env: "prod", Path: "/"}, secretmanager.Replicated())

		// Assert
		// One worker serves every tenant's replication jobs, so a run can queue behind others.
		wait.Until(t, "the replication to open a change request", func() bool { return openRequestCount(t, proj) == 1 },
			wait.Timeout(60*time.Second))
		held := getRequest(t, proj, onlyOpenRequest(t, proj))
		require.Equal(t, []change{{Op: "create", Key: "API_KEY"}}, held.Changes)
		listed, err := proj.Tenant().Admin.API.ListSecretsV4WithResponse(t.Context(), &api.ListSecretsV4Params{
			ProjectId: &proj.ID, Environment: new("dev"),
		})
		require.NoError(t, err)
		require.NotNilf(t, listed.JSON200, "listing dev returned %d: %s", listed.StatusCode(), apierr.Body(listed.Body))
		require.Empty(t, listed.JSON200.Secrets)
		if listed.JSON200.Imports != nil {
			for _, imp := range *listed.JSON200.Imports {
				require.Emptyf(t, imp.Secrets, "the replica already serves %s:%s", imp.Environment, imp.SecretPath)
			}
		}
	})

	t.Run("should keep enforcing an existing policy after the plan loses approvals", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		committer := proj.NewUser(t, fixture.WithPrincipalName("committer"))
		reviewer := proj.NewUser(t, fixture.WithPrincipalName("reviewer"))
		newPolicy(t, proj, []policyMember{userMember(reviewer)})
		tn.SetPlan(t, license.Enterprise().Without(license.SecretApproval))

		// Action
		res := createSecret(t, committer, proj, "API_KEY", "value")

		// Assert
		heldRequest(t, proj, res.Body)
		require.Empty(t, secretmanager.ListSecrets(t, proj, "dev"), "a license check must never change what a policy enforces")
	})

	t.Run("should hold a write to a folder whose path is 1024 characters long", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj := fixture.NewProject(t, h.NewTenant(t), fixture.WithProjectType("secret-manager"))
		committer := proj.NewUser(t, fixture.WithPrincipalName("committer"))
		reviewer := proj.NewUser(t, fixture.WithPrincipalName("reviewer"))
		secretmanager.CreateFolder(t, proj, "dev", longPolicyPath)
		newPolicy(t, proj, []policyMember{userMember(reviewer)}, func(b *api.CreateSecretApprovalPolicyJSONRequestBody) {
			b.SecretPath = longPolicyPath
		})

		// Action
		res, err := committer.API.CreateSecretV4WithResponse(t.Context(), "API_KEY", api.CreateSecretV4JSONRequestBody{
			ProjectId: proj.ID, Environment: "dev", SecretPath: new(longPolicyPath), SecretValue: "value",
		})

		// Assert
		require.NoError(t, err)
		require.Equal(t, []change{{Op: "create", Key: "API_KEY"}}, heldRequest(t, proj, res.Body).Changes)
		require.Empty(t, secretmanager.ListSecrets(t, proj, "dev", secretmanager.WithPath(longPolicyPath)))
	})
}

func TestSecretApprovalPolicy_Create(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should refuse a policy path with a dot folder name on create and update", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		reviewer := proj.NewUser(t, fixture.WithPrincipalName("reviewer"))
		policyID := newPolicy(t, proj, []policyMember{userMember(reviewer)}, func(b *api.CreateSecretApprovalPolicyJSONRequestBody) {
			b.SecretPath = "/prod"
		})

		for _, secretPath := range []string{"/prod/..", "/a/../prod", "/./prod"} {
			// Action
			created, err := tn.Admin.API.CreateSecretApprovalPolicyWithResponse(t.Context(), api.CreateSecretApprovalPolicyJSONRequestBody{
				ProjectId:   proj.ID,
				Environment: new("staging"),
				SecretPath:  secretPath,
				Approvals:   new(float32(1)),
				Approvers:   approverItems(t, []policyMember{userMember(reviewer)}),
			})
			require.NoError(t, err)
			updated, err := tn.Admin.API.UpdateSecretApprovalPolicyWithResponse(t.Context(), policyID.String(),
				api.UpdateSecretApprovalPolicyJSONRequestBody{
					Approvers:  updateApproverItems(t, []policyMember{userMember(reviewer)}),
					SecretPath: new(secretPath),
				})
			require.NoError(t, err)

			// Assert
			require.Equalf(t, http.StatusUnprocessableEntity, created.StatusCode(), "create with %s returned %s", secretPath, apierr.Body(created.Body))
			require.Equalf(t, http.StatusUnprocessableEntity, updated.StatusCode(), "update with %s returned %s", secretPath, apierr.Body(updated.Body))
			require.Contains(t, string(created.Body), "Secret path cannot contain '.' or '..'")
			require.Contains(t, string(updated.Body), "Secret path cannot contain '.' or '..'")
		}
		require.Nil(t, policyAt(t, proj, "staging", "/"))
		require.Nil(t, policyAt(t, proj, "staging", "/prod"))
		require.Equal(t, &policyID, policyAt(t, proj, "dev", "/prod"))
	})

	t.Run("should refuse more required approvals than approvers and create no policy", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		reviewer := proj.NewUser(t, fixture.WithPrincipalName("reviewer"))

		// Action
		res, err := tn.Admin.API.CreateSecretApprovalPolicyWithResponse(t.Context(), api.CreateSecretApprovalPolicyJSONRequestBody{
			ProjectId:   proj.ID,
			Environment: new("dev"),
			SecretPath:  "/",
			Approvals:   new(float32(2)),
			Approvers:   approverItems(t, []policyMember{userMember(reviewer)}),
		})

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, "Approvals cannot be greater than approvers", res.JSON400.Message)
		require.Nil(t, policyAt(t, proj, "dev", "/"))
	})

	t.Run("should refuse a user listed twice when fewer distinct approvers remain than required approvals and create no policy", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		reviewer := proj.NewUser(t, fixture.WithPrincipalName("reviewer"))

		// Action
		res, err := tn.Admin.API.CreateSecretApprovalPolicyWithResponse(t.Context(), api.CreateSecretApprovalPolicyJSONRequestBody{
			ProjectId:   proj.ID,
			Environment: new("dev"),
			SecretPath:  "/",
			Approvals:   new(float32(2)),
			Approvers:   approverItems(t, []policyMember{userMember(reviewer), userMember(reviewer)}),
		})

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusBadRequest, res.StatusCode(), "creating returned %s", apierr.Body(res.Body))
		require.Equal(t, "Step 1 requires 2 approvals but only has 1 approver. Add approvers to the step or lower its required approvals.", apierr.Message(res.Body))
		require.Nil(t, policyAt(t, proj, "dev", "/"))
	})

	t.Run("should refuse an approver list padded with a user entry that names no user and keep the policy's approvers", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		reviewer := proj.NewUser(t, fixture.WithPrincipalName("reviewer"))
		policyID := newPolicy(t, proj, []policyMember{userMember(reviewer)})
		before := policyApproverIDs(t, proj, policyID)
		var empty api.UpdateSecretApprovalPolicyJSONBody_Approvers_Item
		require.NoError(t, json.Unmarshal([]byte(`{"type":"user"}`), &empty))

		// Action
		res, err := tn.Admin.API.UpdateSecretApprovalPolicyWithResponse(t.Context(), policyID.String(),
			api.UpdateSecretApprovalPolicyJSONRequestBody{
				Approvals: new(float32(2)),
				Approvers: append(updateApproverItems(t, []policyMember{userMember(reviewer)}), empty),
			})

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusBadRequest, res.StatusCode(), "updating returned %s", apierr.Body(res.Body))
		require.Equal(t, "Step 1 requires 2 approvals but only has 1 approver. Add approvers to the step or lower its required approvals.", apierr.Message(res.Body))
		require.Equal(t, before, policyApproverIDs(t, proj, policyID))
	})

	t.Run("should allow more required approvals than listed approvers when one is a group", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `A group's size is not fixed, so the approvals count is not checked against it.`)

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		reviewers := fixture.NewGroup(t, tn)
		reviewers.AddUser(t, tn.NewUser(t, harness.WithName("reviewer")))
		proj.GrantGroup(t, reviewers)

		// Action
		res, err := tn.Admin.API.CreateSecretApprovalPolicyWithResponse(t.Context(), api.CreateSecretApprovalPolicyJSONRequestBody{
			ProjectId:   proj.ID,
			Environment: new("dev"),
			SecretPath:  "/",
			Approvals:   new(float32(2)),
			Approvers:   approverItems(t, []policyMember{groupMember(reviewers)}),
		})

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, res.JSON200, "creating returned %d: %s", res.StatusCode(), res.Body)
		require.Equal(t, res.JSON200.Approval.Id, *policyAt(t, proj, "dev", "/"))
	})

	t.Run("should refuse a second policy on the same path and environment", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		reviewer := proj.NewUser(t, fixture.WithPrincipalName("reviewer"))
		first := newPolicy(t, proj, []policyMember{userMember(reviewer)})

		// Action
		res, err := tn.Admin.API.CreateSecretApprovalPolicyWithResponse(t.Context(), api.CreateSecretApprovalPolicyJSONRequestBody{
			ProjectId:   proj.ID,
			Environment: new("dev"),
			SecretPath:  "/",
			Approvers:   approverItems(t, []policyMember{userMember(reviewer)}),
		})

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, "A policy for secret path '/' already exists in environment 'dev'", res.JSON400.Message)
		require.Equal(t, first, *policyAt(t, proj, "dev", "/"))
	})

	t.Run("should accept a user approver who is in the project only through a group", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		viaGroup := tn.NewUser(t, harness.WithName("via-group"))
		reviewers := fixture.NewGroup(t, tn)
		reviewers.AddUser(t, viaGroup)
		proj.GrantGroup(t, reviewers)

		// Action
		policyID := newPolicy(t, proj, []policyMember{userMember(viaGroup)})

		// Assert
		require.Equal(t, policyID, *policyAt(t, proj, "dev", "/"))
	})

	t.Run("should refuse a user approver who is not a member of the project", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		outsider := tn.NewUser(t, harness.WithName("outsider"))

		// Action
		res, err := tn.Admin.API.CreateSecretApprovalPolicyWithResponse(t.Context(), api.CreateSecretApprovalPolicyJSONRequestBody{
			ProjectId:   proj.ID,
			Environment: new("dev"),
			SecretPath:  "/",
			Approvers:   approverItems(t, []policyMember{userMember(outsider)}),
		})

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Contains(t, res.JSON400.Message, "Some users are not members of the project")
		require.Nil(t, policyAt(t, proj, "dev", "/"))
	})

	t.Run("should refuse a group approver that is not a member of the project", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		outsiders := fixture.NewGroup(t, tn)
		outsiders.AddUser(t, tn.NewUser(t, harness.WithName("outsider")))

		// Action
		res, err := tn.Admin.API.CreateSecretApprovalPolicyWithResponse(t.Context(), api.CreateSecretApprovalPolicyJSONRequestBody{
			ProjectId:   proj.ID,
			Environment: new("dev"),
			SecretPath:  "/",
			Approvers:   approverItems(t, []policyMember{groupMember(outsiders)}),
		})

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Contains(t, res.JSON400.Message, "Some groups are not members of the project")
		require.Nil(t, policyAt(t, proj, "dev", "/"))
	})

	t.Run("should refuse a project member without permission to manage policies", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj := fixture.NewProject(t, h.NewTenant(t), fixture.WithProjectType("secret-manager"))
		reviewer := proj.NewUser(t, fixture.WithPrincipalName("reviewer"))
		member := proj.NewMachineIdentity(t, fixture.WithRoles("member"))

		// Action
		res, err := member.API.CreateSecretApprovalPolicyWithResponse(t.Context(), api.CreateSecretApprovalPolicyJSONRequestBody{
			ProjectId:   proj.ID,
			Environment: new("dev"),
			SecretPath:  "/",
			Approvers:   approverItems(t, []policyMember{userMember(reviewer)}),
		})

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusForbidden, res.StatusCode(), "a member created a policy: %s", res.Body)
		require.Nil(t, policyAt(t, proj, "dev", "/"))
	})

	t.Run("should refuse a policy when the plan does not include it, leaving writes direct", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t, harness.WithPlan(license.Enterprise().Without(license.SecretApproval)))
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		committer := proj.NewUser(t, fixture.WithPrincipalName("committer"))
		reviewer := proj.NewUser(t, fixture.WithPrincipalName("reviewer"))

		// Action
		res, err := tn.Admin.API.CreateSecretApprovalPolicyWithResponse(t.Context(), api.CreateSecretApprovalPolicyJSONRequestBody{
			ProjectId:   proj.ID,
			Environment: new("dev"),
			SecretPath:  "/",
			Approvers:   approverItems(t, []policyMember{userMember(reviewer)}),
		})

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t,
			"Failed to create secret approval policy due to plan restriction. Upgrade plan to create secret approval policy.",
			res.JSON400.Message)
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "value", secretmanager.As(committer))
	})

	t.Run("should refuse and create no policy when a secret change policy receives a delegated approval", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		reviewer := proj.NewUser(t, fixture.WithPrincipalName("reviewer"))
		conn := newDelegatedApprovalSystem(t, tn)

		// Action
		res, err := tn.Admin.API.CreateSecretApprovalPolicyWithBodyWithResponse(t.Context(), "application/json",
			jsonBody(t, map[string]any{
				"projectId":         proj.ID,
				"environment":       "dev",
				"secretPath":        "/",
				"approvers":         []map[string]any{{"type": "user", "id": reviewer.ID}},
				"delegatedApproval": delegatedApproval(conn),
			}))

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusBadRequest, res.StatusCode(), "%s", apierr.Body(res.Body))
		require.Equal(t,
			"Only secret access policies can be handled by a delegated approval system. Remove delegatedApproval from the request.",
			res.JSON400.Message)
		require.Nil(t, policyAt(t, proj, "dev", "/"))
	})

	t.Run("should save a policy path of 1024 characters on create and update", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		reviewer := proj.NewUser(t, fixture.WithPrincipalName("reviewer"))
		moved := newPolicy(t, proj, []policyMember{userMember(reviewer)}, func(b *api.CreateSecretApprovalPolicyJSONRequestBody) {
			b.Environment = new("staging")
		})

		// Action
		created := newPolicy(t, proj, []policyMember{userMember(reviewer)}, func(b *api.CreateSecretApprovalPolicyJSONRequestBody) {
			b.SecretPath = longPolicyPath
		})
		updated, err := tn.Admin.API.UpdateSecretApprovalPolicyWithResponse(t.Context(), moved.String(),
			api.UpdateSecretApprovalPolicyJSONRequestBody{
				Approvers:  updateApproverItems(t, []policyMember{userMember(reviewer)}),
				SecretPath: new(longPolicyPath),
			})

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, updated.StatusCode(), "update returned %s", apierr.Body(updated.Body))
		require.Equal(t, &created, policyAt(t, proj, "dev", longPolicyPath))
		require.Equal(t, &moved, policyAt(t, proj, "staging", longPolicyPath))
		require.Nil(t, policyAt(t, proj, "staging", "/"))
	})

	t.Run("should refuse a policy path over 1024 characters on create and update", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		reviewer := proj.NewUser(t, fixture.WithPrincipalName("reviewer"))
		policyID := newPolicy(t, proj, []policyMember{userMember(reviewer)}, func(b *api.CreateSecretApprovalPolicyJSONRequestBody) {
			b.SecretPath = "/prod"
		})
		tooLong := longPolicyPath + "a"

		// Action
		created, err := tn.Admin.API.CreateSecretApprovalPolicyWithResponse(t.Context(), api.CreateSecretApprovalPolicyJSONRequestBody{
			ProjectId:   proj.ID,
			Environment: new("staging"),
			SecretPath:  tooLong,
			Approvals:   new(float32(1)),
			Approvers:   approverItems(t, []policyMember{userMember(reviewer)}),
		})
		require.NoError(t, err)
		updated, err := tn.Admin.API.UpdateSecretApprovalPolicyWithResponse(t.Context(), policyID.String(),
			api.UpdateSecretApprovalPolicyJSONRequestBody{
				Approvers:  updateApproverItems(t, []policyMember{userMember(reviewer)}),
				SecretPath: new(tooLong),
			})
		require.NoError(t, err)

		// Assert
		require.Equalf(t, http.StatusUnprocessableEntity, created.StatusCode(), "create returned %s", apierr.Body(created.Body))
		require.Equalf(t, http.StatusUnprocessableEntity, updated.StatusCode(), "update returned %s", apierr.Body(updated.Body))
		require.Contains(t, string(created.Body), "String must contain at most 1024 character(s)")
		require.Contains(t, string(updated.Body), "String must contain at most 1024 character(s)")
		require.Nil(t, policyAt(t, proj, "staging", "/"))
		require.Equal(t, &policyID, policyAt(t, proj, "dev", "/prod"))
	})
}

func TestSecretApprovalPolicy_Delete(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should close the policy's open requests and let writes through once it is deleted", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		committer := proj.NewUser(t, fixture.WithPrincipalName("committer"))
		reviewer := proj.NewUser(t, fixture.WithPrincipalName("reviewer"))
		policyID := newPolicy(t, proj, []policyMember{userMember(reviewer)})
		pending := heldRequest(t, proj, createSecret(t, committer, proj, "PENDING", "value").Body)

		// Action
		res, err := tn.Admin.API.DeleteSecretApprovalPolicyWithResponse(t.Context(), policyID.String())
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "deleting the policy returned %s", res.Body)

		// Assert
		require.Equal(t, "close", getRequest(t, proj, pending.ID).Status)
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "value", secretmanager.As(committer))
	})
}

// policyApproverIDs reads back the ids of a policy's approvers.
func policyApproverIDs(t *testing.T, proj *fixture.Project, policyID uuid.UUID) []string {
	t.Helper()
	res, err := proj.Tenant().Admin.API.GetSecretApprovalPolicyWithResponse(t.Context(), policyID.String())
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, res.StatusCode(), "reading policy %s returned %s", policyID, apierr.Body(res.Body))
	var out struct {
		Approval struct {
			Approvers []struct {
				ID string `json:"id"`
			} `json:"approvers"`
		} `json:"approval"`
	}
	require.NoErrorf(t, json.Unmarshal(res.Body, &out), "reading the policy: %s", res.Body)
	ids := []string{}
	for _, approver := range out.Approval.Approvers {
		ids = append(ids, approver.ID)
	}
	return ids
}
