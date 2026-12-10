package externalca_test

import (
	"net/http"
	"strings"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/azureadcs"
	"github.com/Infisical/infisical/tests/fixture/pki"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/infra/fakenet"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/Infisical/infisical/tests/internal/spec"
	"github.com/stretchr/testify/require"
)

// azureADCSProfile is a profile on the CA that requests certificates under template.
func azureADCSProfile(t *testing.T, tn *harness.Tenant, proj *pki.Project, ca pki.CA, template string) pki.Profile {
	t.Helper()
	return azureADCSProfileUnder(t, tn, proj, ca, template, pki.AllowAll(t))
}

func azureADCSProfileUnder(t *testing.T, tn *harness.Tenant, proj *pki.Project, ca pki.CA, template string, policyBody api.CreateCertificatePolicyJSONRequestBody) pki.Profile {
	t.Helper()
	policy := pki.NewPolicy(t, proj, policyBody)
	var external api.CreateCertificateProfileJSONBody_ExternalConfigs
	require.NoError(t, external.FromCreateCertificateProfileJSONBodyExternalConfigs0(api.CreateCertificateProfileJSONBodyExternalConfigs0{Template: template}))
	slug := "profile-" + id.Short()
	res, err := tn.Admin.API.CreateCertificateProfileWithResponse(t.Context(), api.CreateCertificateProfileJSONRequestBody{
		ProjectId:           new(proj.ID.String()),
		Slug:                slug,
		CaId:                &ca.ID,
		CertificatePolicyId: policy.ID,
		ExternalConfigs:     &external,
	})
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "creating a profile returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return pki.Profile{ID: res.JSON200.CertificateProfile.Id, Slug: slug}
}

func TestAzureADCSCA_Issue(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should issue under the profile's certificate template, signed by the AD CS CA", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		ca, adcs := pki.NewAzureADCSCA(t, proj)
		adcs.Seed(t, azureadcs.WithTemplates("HarnessWebServer"))
		o := orderIssuerOn(t, proj, azureADCSProfile(t, tn, proj, ca, "HarnessWebServer"))
		name := id.Short() + ".adcs.test"

		// Action
		res := o.order(t, pki.ServerCertificate(name))

		// Assert
		got := o.Settled(t, res.JSON200.CertificateRequestId)
		require.Equal(t, api.GetCertificateRequest200JSONResponseBodyStatusIssued, got.JSON200.Status, "error: %v", got.JSON200.ErrorMessage)
		leaf := pki.ParseLeaf(t, *got.JSON200.Certificate)
		require.Equal(t, name, leaf.Subject.CommonName)
		require.NoError(t, leaf.CheckSignatureFrom(pki.ParseLeaf(t, adcs.State(t).Root)))
		adcs.ExpectEvent[azureadcs.CertificateIssued](t, func(e azureadcs.CertificateIssued) bool { return e.Template == "HarnessWebServer" })
	})

	t.Run("should fail without submitting again when AD CS drops the connection on the certificate request", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		ca, adcs := pki.NewAzureADCSCA(t, proj)
		adcs.Seed(t, azureadcs.WithTemplates("HarnessWebServer"))
		o := orderIssuerOn(t, proj, azureADCSProfile(t, tn, proj, ca, "HarnessWebServer"))
		adcs.Fail(t, http.MethodPost, adcs.SubmitPath(), 0, fakenet.Times(1), fakenet.Hangup())

		// Action
		res := o.order(t, pki.ServerCertificate(id.Short()+".adcs.test"))

		// Assert
		got := o.Settled(t, res.JSON200.CertificateRequestId)
		require.Equal(t, api.GetCertificateRequest200JSONResponseBodyStatusFailed, got.JSON200.Status)
		require.NotNil(t, got.JSON200.ErrorMessage)
		require.True(t, strings.Contains(*got.JSON200.ErrorMessage, "check the CA's issued and pending requests"), "error: %s", *got.JSON200.ErrorMessage)
		require.Equal(t, 1, adcs.Received(t, http.MethodPost, adcs.SubmitPath()))
	})

	t.Run("should issue an order with no TTL on a profile with no default TTL", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, "The certificate template decides validity, so the UI sends no TTL for an AD CS profile.")

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		ca, adcs := pki.NewAzureADCSCA(t, proj)
		adcs.Seed(t, azureadcs.WithTemplates("HarnessWebServer"))
		o := orderIssuerOn(t, proj, azureADCSProfile(t, tn, proj, ca, "HarnessWebServer"))
		body := pki.ServerCertificate(id.Short() + ".adcs.test")
		body.Attributes.Ttl = nil

		// Action
		res := o.order(t, body)

		// Assert
		got := o.Settled(t, res.JSON200.CertificateRequestId)
		require.Equal(t, api.GetCertificateRequest200JSONResponseBodyStatusIssued, got.JSON200.Status, "error: %v", got.JSON200.ErrorMessage)
		require.NoError(t, pki.ParseLeaf(t, *got.JSON200.Certificate).CheckSignatureFrom(pki.ParseLeaf(t, adcs.State(t).Root)))
	})

	t.Run("should issue an order with no TTL once a separate approver approves it under a policy capped below a year", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, "Approval used to check a no-TTL request against the 1y queue fallback, refusing it under any policy capped below a year.")

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		ca, adcs := pki.NewAzureADCSCA(t, proj)
		adcs.Seed(t, azureadcs.WithTemplates("HarnessWebServer"))
		policyBody := pki.AllowAll(t)
		policyBody.Validity.Max = new("90d")
		profile := azureADCSProfileUnder(t, tn, proj, ca, "HarnessWebServer", policyBody)
		o := orderIssuerOn(t, proj, profile)
		approver := pki.NewMember(t, o.App, "approver", "admin")
		pki.NewApprovalPolicy(t, o.App, profile, pki.UserApprover(approver.ID))
		body := pki.ServerCertificate(id.Short() + ".adcs.test")
		body.Attributes.Ttl = nil
		res := o.order(t, body)
		require.NotNil(t, res.JSON200.Status)
		require.Equal(t, api.CreateCertificate200JSONResponseBodyStatusPendingApproval, *res.JSON200.Status)

		// Action
		approved, err := approver.API.ApproveCertRequestApprovalRequestWithResponse(t.Context(), pki.ApprovalFor(t, o.App, res.JSON200.CertificateRequestId), api.ApproveCertRequestApprovalRequestJSONRequestBody{})
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, approved.StatusCode(), "approving: %s", apierr.Body(approved.Body))

		// Assert
		got := o.Settled(t, res.JSON200.CertificateRequestId)
		require.Equal(t, api.GetCertificateRequest200JSONResponseBodyStatusIssued, got.JSON200.Status, "error: %v", got.JSON200.ErrorMessage)
	})
}
