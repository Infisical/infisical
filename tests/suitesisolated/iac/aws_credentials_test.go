package iac_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/fakes/aws"
	fixturepam "github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/stretchr/testify/require"
)

// A run gets AWS credentials by Infisical assuming the role of an AWS App Connection when
// the run's job asks for its variables, so no AWS key is stored as a variable.
func TestIacAwsCredentials(t *testing.T) {
	h := harness.From(t)

	t.Run("should hand a job the session of the project's role over AWS keys set as variables", func(t *testing.T) {
		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		connectionID, roleArn, _ := roleConnection(t, tn)
		for _, variable := range []map[string]any{
			{"key": "AWS_ACCESS_KEY_ID", "category": "env", "value": "AKIASTOREDKEY", "isSensitive": false},
			{"key": "AWS_REGION", "category": "env", "value": "eu-west-1", "isSensitive": false},
		} {
			created, err := tn.Admin.API.CreateIacVariableWithBodyWithResponse(t.Context(), proj.project.ID, "application/json",
				fixturepam.JSONBody(t, variable))
			require.NoError(t, err)
			require.Equalf(t, http.StatusOK, created.StatusCode(), "creating a variable: %s", apierr.Body(created.Body))
		}
		saved, err := tn.Admin.API.SaveIacAwsCredentialsWithBodyWithResponse(t.Context(), proj.project.ID, "application/json",
			credentialsBody(t, connectionID, nil))
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, saved.StatusCode(), "saving the credentials: %s", apierr.Body(saved.Body))
		sts := infisicalSTS(t, tn)

		// Action
		status, body, env := proj.planJobVariables(t)

		// Assert
		require.Equalf(t, http.StatusOK, status, "reading the job's variables: %s", apierr.Body(body))
		require.NotEmpty(t, env["AWS_SECRET_ACCESS_KEY"])
		require.NotEmpty(t, env["AWS_SESSION_TOKEN"])
		require.NotEqual(t, "AKIASTOREDKEY", env["AWS_ACCESS_KEY_ID"], "the stored key was handed over beside the role's session")
		require.Equal(t, "eu-west-1", env["AWS_REGION"], "the region the project sets itself was replaced")
		require.NotContains(t, env, "AWS_DEFAULT_REGION", "a second region was added beside the one the project sets")
		sts.ExpectEvent(t, func(e aws.RoleAssumed) bool {
			return e.RoleArn == roleArn && e.ExternalID == tn.OrgID.String()
		})
	})

	t.Run("should plan with the stack's plan connection instead of the project's apply connection", func(t *testing.T) {
		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		projectConnection, projectRole, _ := roleConnection(t, tn)
		applyConnection, applyRole, _ := roleConnection(t, tn)
		planConnection, planRole, _ := roleConnection(t, tn)
		saved, err := tn.Admin.API.SaveIacAwsCredentialsWithBodyWithResponse(t.Context(), proj.project.ID, "application/json",
			credentialsBody(t, projectConnection, nil))
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, saved.StatusCode(), "saving the project's credentials: %s", apierr.Body(saved.Body))
		own, err := tn.Admin.API.SaveIacStackAwsCredentialsWithBodyWithResponse(t.Context(), proj.project.ID, proj.stackID, "application/json",
			credentialsBody(t, applyConnection, &planConnection))
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, own.StatusCode(), "saving the stack's credentials: %s", apierr.Body(own.Body))
		sts := infisicalSTS(t, tn)

		// Action
		status, body, env := proj.planJobVariables(t)

		// Assert
		require.Equalf(t, http.StatusOK, status, "reading the job's variables: %s", apierr.Body(body))
		require.NotEmpty(t, env["AWS_SESSION_TOKEN"])
		sts.ExpectEvent(t, func(e aws.RoleAssumed) bool { return e.RoleArn == planRole })
		sts.ExpectNoEvent(t, func(e aws.RoleAssumed) bool { return e.RoleArn == applyRole || e.RoleArn == projectRole })
	})

	t.Run("should stop issuing credentials once the project's are removed", func(t *testing.T) {
		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		connection, roleArn, _ := roleConnection(t, tn)
		saved, err := tn.Admin.API.SaveIacAwsCredentialsWithBodyWithResponse(t.Context(), proj.project.ID, "application/json",
			credentialsBody(t, connection, nil))
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, saved.StatusCode(), "saving the project's credentials: %s", apierr.Body(saved.Body))
		own, err := tn.Admin.API.GetIacStackAwsCredentialsWithResponse(t.Context(), proj.project.ID, proj.stackID)
		require.NoError(t, err)
		require.NotNilf(t, own.JSON200, "reading the stack's credentials returned %d: %s", own.StatusCode(), apierr.Body(own.Body))
		require.Nil(t, own.JSON200.Credential, "the project's credentials were reported as the stack's own")
		sts := infisicalSTS(t, tn)

		// Action
		removed, err := tn.Admin.API.DeleteIacAwsCredentialsWithResponse(t.Context(), proj.project.ID)
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, removed.StatusCode(), "removing the project's credentials: %s", apierr.Body(removed.Body))
		status, body, env := proj.planJobVariables(t)

		// Assert
		require.Equalf(t, http.StatusOK, status, "reading the job's variables: %s", apierr.Body(body))
		require.NotContains(t, env, "AWS_ACCESS_KEY_ID")
		require.NotContains(t, env, "AWS_SESSION_TOKEN")
		sts.ExpectNoEvent(t, func(e aws.RoleAssumed) bool { return e.RoleArn == roleArn })
	})

	t.Run("should refuse a job its variables once the role stops trusting Infisical", func(t *testing.T) {
		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		connectionID, _, account := roleConnection(t, tn)
		saved, err := tn.Admin.API.SaveIacAwsCredentialsWithBodyWithResponse(t.Context(), proj.project.ID, "application/json",
			credentialsBody(t, connectionID, nil))
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, saved.StatusCode(), "saving the credentials: %s", apierr.Body(saved.Body))
		trustExternalID(t, tn, account, "another-external-id")

		// Action
		status, body, env := proj.planJobVariables(t)

		// Assert
		require.Equal(t, http.StatusBadRequest, status)
		require.Contains(t, apierr.Message(body), "AWS refused to hand this run credentials")
		require.Empty(t, env)
	})
}
