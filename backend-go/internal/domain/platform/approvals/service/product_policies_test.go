package service_test

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/domain/platform/approvals/service"
	approvalstest "github.com/infisical/api/internal/domain/platform/approvals/testing"
)

func TestProductPolicyValidation(t *testing.T) {
	for _, tc := range []struct {
		name                    string
		kind                    models.PolicyType
		conditions, constraints string
		message                 string
	}{
		{"pam duration", models.PolicyTypePamAccess, `[]`, `{"accessDuration":{"min":"30s","max":"7d"}}`, ""},
		{"pam too long", models.PolicyTypePamAccess, `[]`, `{"accessDuration":{"min":"1m","max":"8d"}}`, "7 days"},
		{"action profile", models.PolicyTypeCertDeletion, `[{"profileNames":["web"]}]`, `{}`, ""},
		{"action no profiles", models.PolicyTypeCertRevocation, `[]`, `{}`, "conditions"},
		{"signing count", models.PolicyTypeCertCodeSigning, `[]`, `{"maxSignings":1}`, ""},
		{"signing no limits", models.PolicyTypeCertCodeSigning, `[]`, `{}`, "At least one constraint"},
		{"renewal operation", models.PolicyTypeCertRequest, `[]`, `{"operation":"renewal"}`, ""},
		{"invalid operation", models.PolicyTypeCertRequest, `[]`, `{"operation":"other"}`, "Invalid enum value"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := service.ProductPolicyValidation(tc.kind, json.RawMessage(tc.conditions), json.RawMessage(tc.constraints))
			if tc.message == "" {
				require.NoError(t, err)
				return
			}
			require.ErrorContains(t, err, tc.message)
		})
	}
}

func TestCertificateRequestMatch(t *testing.T) {
	policies := approvalstest.NewFake().Stores().Policies
	active := true
	for _, candidate := range []struct{ id, operation string }{{"first", "issuance"}, {"second", "renewal"}} {
		_, err := policies.Create(t.Context(), models.RestorePolicy(&models.PolicyRecord{
			ID: candidate.id, ProjectID: "project", Type: string(models.PolicyTypeCertRequest), IsActive: &active,
			Conditions:  json.RawMessage(`[{"profileNames":["web"]}]`),
			Constraints: json.RawMessage(`{"operation":"` + candidate.operation + `"}`),
		}))
		require.NoError(t, err)
	}
	for _, tc := range []struct{ input, want string }{
		{`{"profileName":"web"}`, "first"},
		{`{"profileName":"web","operation":"renewal"}`, "second"},
		{`{"profileName":"other"}`, ""},
		{`{"profileName":"web","applicationId":"other"}`, ""},
	} {
		policy, err := service.MatchProductPolicy(t.Context(), policies, models.PolicyTypeCertRequest, "project", json.RawMessage(tc.input))
		require.NoError(t, err)
		if tc.want == "" {
			require.Nil(t, policy)
		} else {
			require.Equal(t, tc.want, policy.ID())
		}
	}
	_, err := service.MatchProductPolicy(t.Context(), policies, models.PolicyTypeCertRequest, "project", json.RawMessage(`[]`))
	require.ErrorContains(t, err, "Invalid approval policy inputs")
	original, err := service.MergeCertificateRequestConstraints(json.RawMessage(`{"operation":"renewal"}`), json.RawMessage(`{}`))
	require.NoError(t, err)
	require.JSONEq(t, `{"operation":"renewal"}`, string(original))
	_, err = service.MergeCertificateRequestConstraints(json.RawMessage(`{}`), json.RawMessage(`{"operation":"renewal"}`))
	require.ErrorContains(t, err, "can't be changed")
}

func TestSecretAccessMatchAndProductGrantWindows(t *testing.T) {
	wide := models.RestorePolicy(&models.PolicyRecord{ID: "wide"})
	narrow := models.RestorePolicy(&models.PolicyRecord{ID: "narrow"})
	paths := []service.SecretAccessPolicyPath{{Policy: wide, Path: "/apps/**"}, {Policy: narrow, Path: "/apps/*"}}
	require.Same(t, narrow, service.MatchSecretAccessPath(paths, "/apps/web"))
	require.Same(t, wide, service.MatchSecretAccessPath(paths, "/apps/**"))
	require.Nil(t, service.MatchSecretAccessPath(paths, "/db"))
	now := time.Date(2025, 1, 1, 0, 0, 0, 0, time.UTC)
	pam, err := service.PreparePAMGrant(json.RawMessage(`{"accountId":"account","folderId":"folder","duration":"1h"}`), 30*time.Minute, now)
	require.NoError(t, err)
	require.Equal(t, now.Add(30*time.Minute), *pam.ExpiresAt)
	require.False(t, service.PAMGrantMatches(pam.Attributes, json.RawMessage(`{"accountId":"account","accessType":"credential"}`)))
	require.True(t, service.PAMGrantMatches(pam.Attributes, json.RawMessage(`{"accountId":"account","accessType":"session"}`)))
	signing, err := service.PrepareSigningGrant(json.RawMessage(`{"signerId":"signer","signerName":"ci","requestedSignings":2,"requestedWindowDuration":"1h"}`), now)
	require.NoError(t, err)
	require.Equal(t, now.Add(time.Hour), *signing.ExpiresAt)
	require.JSONEq(t, `{"signerId":"signer","signerName":"ci","maxSignings":2,"windowStart":"2025-01-01T00:00:00.000Z"}`, string(signing.Attributes))
	require.False(t, service.SigningGrantHasStarted(signing.Attributes, now.Add(-time.Second)))
	_, err = service.PrepareSigningGrant(json.RawMessage(`{}`), now)
	require.ErrorContains(t, err, "Invalid signing approval request")
	require.Equal(t, `sign --keypass *** --password=*** /pin:***`,
		service.RedactSigningCommand(`sign --keypass "example" --password=example /pin:example`))
	require.Equal(t, "sign --file example", service.RedactSigningCommand("sign --file example"))

	secret, err := service.PrepareSecretAccessGrant(json.RawMessage(`{"permissions":[["read","secrets"]],"isTemporary":true,"temporaryRange":"30m"}`), now)
	require.NoError(t, err)
	require.Equal(t, now.Add(30*time.Minute), *secret.ExpiresAt)
	require.True(t, service.SecretAccessGrantMatches(secret.Attributes, json.RawMessage(`{"permissions":[["read","secrets"]],"isTemporary":true}`)))
	require.False(t, service.SecretAccessGrantMatches(secret.Attributes, json.RawMessage(`{"permissions":[["read","secrets"]],"isTemporary":false}`)))
	_, err = service.PrepareSecretAccessGrant(json.RawMessage(`{"isTemporary":true}`), now)
	require.ErrorContains(t, err, "Temporary range is required")
}
