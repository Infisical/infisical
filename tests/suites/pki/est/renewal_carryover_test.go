package est_test

import (
	"bytes"
	"context"
	"fmt"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/pki"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/Infisical/infisical/tests/internal/wait"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestEstApplicationEnrollment_RenewalCarriesSyncsAndMetadata(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should give the new certificate the metadata and the place in a metadata sync of the one it replaces", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		p := newEstProfile(t, tn, api.SetPkiApplicationEstEnrollmentJSONRequestBody{}, pki.AllowAll(t))
		key, name := newKey(t), id.Short()+".est.test"
		issued := p.mustEnroll(t, key, name)
		original := p.stored(t, tn, issued)
		syncID := p.newTaggedSync(t, tn, original.ID)

		// Action
		renewed := p.linkReenroll(t, key, name, issued)

		// Assert
		replacement := p.stored(t, tn, renewed)
		require.Equal(t, map[string]string{"team": "edge"}, metadataOf(t, tn, replacement.ID))
		require.Contains(t, syncCertificates(t, tn, syncID), replacement.ID)
	})

	t.Run("should give the new certificate the metadata and the place in a metadata sync of the one it replaces when the renewal is approved", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newApprovalGated(t, tn, "renewal")
		original := g.stored(t, tn, g.issued)
		syncID := g.newTaggedSync(t, tn, original.ID)
		held := g.reenroll(t, newCSR(t, g.key, g.name), enrollOpts{clientCert: g.issued})
		require.Equalf(t, http.StatusBadRequest, held.StatusCode(), "the re-enrollment: %s", apierr.Body(held.Body))
		pending := g.pending(t)
		require.Len(t, pending, 1)

		// Action
		res, err := g.approver.API.ApproveCertRequestApprovalRequestWithResponse(t.Context(), pending[0].id, api.ApproveCertRequestApprovalRequestJSONRequestBody{})

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "approving: %s", apierr.Body(res.Body))
		replacement := issuedCertificateOf(t, tn, pending[0].certificateRequestID)
		require.Equal(t, map[string]string{"team": "edge"}, metadataOf(t, tn, replacement))
		require.Contains(t, syncCertificates(t, tn, syncID), replacement)
	})
}

// newTaggedSync tags the certificate team=edge and creates a sync on the application that holds
// every certificate with that tag, then waits until the sync holds the certificate.
func (p estProfile) newTaggedSync(t *testing.T, tn *harness.Tenant, certID uuid.UUID) uuid.UUID {
	t.Helper()
	tagged, err := tn.Admin.API.UpdateCertificateWithBodyWithResponse(t.Context(), certID, "application/json",
		bytes.NewReader([]byte(`{"metadata":[{"key":"team","value":"edge"}]}`)))
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, tagged.StatusCode(), "tagging the certificate: %s", apierr.Body(tagged.Body))

	conn := fixture.NewAppConnection(t, tn, fixture.AWSAccessKeyAppConnection)
	body := api.CreateAwsSecretsManagerPkiSyncJSONRequestBody{
		Name:          "sm-" + id.Short(),
		ConnectionId:  conn.ID.String(),
		ApplicationId: &p.App.ID,
	}
	body.DestinationConfig.Region = api.CreateAwsSecretsManagerPkiSyncJSONBodyDestinationConfigRegionUsEast1
	body.SyncOptions.CertificateNameSchema = "infisical-{{certificateId}}"
	body.Filters = &struct {
		CertificateOrderIds *[]uuid.UUID `json:"certificateOrderIds,omitempty"`
		Metadata            *[]struct {
			Key   string  `json:"key"`
			Value *string `json:"value,omitempty"`
		} `json:"metadata,omitempty"`
		ProfileIds *[]uuid.UUID `json:"profileIds,omitempty"`
	}{Metadata: &[]struct {
		Key   string  `json:"key"`
		Value *string `json:"value,omitempty"`
	}{{Key: "team", Value: new("edge")}}}
	created, err := tn.Admin.API.CreateAwsSecretsManagerPkiSyncWithResponse(t.Context(), body)
	require.NoError(t, err)
	require.NotNilf(t, created.JSON200, "creating the sync returned %d: %s", created.StatusCode(), apierr.Body(created.Body))

	syncID := created.JSON200.Id
	_, err = wait.For(t.Context(), func(ctx context.Context) (struct{}, bool, error) {
		res, err := tn.Admin.API.ListPkiSyncCertificatesWithResponse(ctx, syncID, &api.ListPkiSyncCertificatesParams{})
		if err != nil {
			return struct{}{}, false, err
		}
		if res.JSON200 == nil {
			return struct{}{}, false, fmt.Errorf("listing the sync's certificates returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		}
		for _, c := range res.JSON200.Certificates {
			if c.CertificateId == certID {
				return struct{}{}, true, nil
			}
		}
		return struct{}{}, false, nil
	})
	require.NoError(t, err, "the sync never held the tagged certificate")
	return syncID
}

// syncCertificates lists the ids of the certificates a sync holds.
func syncCertificates(t *testing.T, tn *harness.Tenant, syncID uuid.UUID) []uuid.UUID {
	t.Helper()
	res, err := tn.Admin.API.ListPkiSyncCertificatesWithResponse(t.Context(), syncID, &api.ListPkiSyncCertificatesParams{})
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "listing the sync's certificates returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	var out []uuid.UUID
	for _, c := range res.JSON200.Certificates {
		out = append(out, c.CertificateId)
	}
	return out
}

// metadataOf reads a certificate's metadata as key to value.
func metadataOf(t *testing.T, tn *harness.Tenant, certID uuid.UUID) map[string]string {
	t.Helper()
	out := map[string]string{}
	if got := pki.ReadCertificate(t, tn.Admin, certID).JSON200.Certificate.Metadata; got != nil {
		for _, m := range *got {
			out[m.Key] = m.Value
		}
	}
	return out
}

// issuedCertificateOf waits for an approved certificate request to issue and returns its certificate's id.
func issuedCertificateOf(t *testing.T, tn *harness.Tenant, certificateRequestID string) uuid.UUID {
	t.Helper()
	issued := pki.WaitRequest(t, tn.Admin, certificateRequestID,
		[]api.GetCertificateRequest200JSONResponseBodyStatus{api.GetCertificateRequest200JSONResponseBodyStatusIssued})
	require.NotNil(t, issued.JSON200.CertificateId)
	certID, err := uuid.Parse(*issued.JSON200.CertificateId)
	require.NoError(t, err)
	return certID
}
