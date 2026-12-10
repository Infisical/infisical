package pki

import (
	"context"
	"fmt"
	"net/http"
	"slices"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/wait"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

// Requests is how many certificate requests the profile has received, as the tenant
// admin sees them, so a refusal can show that nothing was issued.
func Requests(tt *testing.T, p *Project, profile Profile) int {
	tt.Helper()
	return int(ProfileRequests(tt, p, profile).JSON200.TotalCount)
}

// ProfileRequests is the certificate requests the profile has received, as the tenant
// admin finds them.
func ProfileRequests(tt *testing.T, p *Project, profile Profile) *api.SearchCertificateRequestsResponse {
	tt.Helper()
	res, err := p.tn.Admin.API.SearchCertificateRequestsWithResponse(tt.Context(), api.SearchCertificateRequestsJSONRequestBody{ProfileIds: &[]uuid.UUID{profile.ID}})
	require.NoError(tt, err, "searching certificate requests")
	require.NotNilf(tt, res.JSON200, "searching certificate requests returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return res
}

var finalRequestStatuses = []api.GetCertificateRequest200JSONResponseBodyStatus{
	api.GetCertificateRequest200JSONResponseBodyStatusIssued,
	api.GetCertificateRequest200JSONResponseBodyStatusFailed,
	api.GetCertificateRequest200JSONResponseBodyStatusRejected,
}

// WaitRequest polls a certificate request as `as` until it reaches one of want, and
// fails as soon as it reaches a final status outside want or the read is refused in a
// way polling cannot clear. Transport errors, 429s and 5xx responses are retried.
func WaitRequest(tt *testing.T, as *harness.Principal, requestID string, want []api.GetCertificateRequest200JSONResponseBodyStatus, opts ...wait.Option) *api.GetCertificateRequestResponse {
	tt.Helper()
	reqID, err := uuid.Parse(requestID)
	require.NoError(tt, err)
	res := pollDescribed(tt, "reading the certificate request", func(ctx context.Context) (*api.GetCertificateRequestResponse, int, []byte, error) {
		res, status, body, err := ReadResponse(ctx, func(ctx context.Context) (*api.GetCertificateRequestResponse, error) {
			return as.API.GetCertificateRequestWithResponse(ctx, reqID)
		})
		if err == nil && status == http.StatusOK && res.JSON200 == nil {
			err = fmt.Errorf("content type %q", res.HTTPResponse.Header.Get("Content-Type"))
		}
		return res, status, body, err
	}, func(res *api.GetCertificateRequestResponse) bool {
		return slices.Contains(want, res.JSON200.Status) || slices.Contains(finalRequestStatuses, res.JSON200.Status)
	}, describeRequest, opts...)
	if status := res.JSON200.Status; !slices.Contains(want, status) {
		msg := "<none>"
		if res.JSON200.ErrorMessage != nil {
			msg = *res.JSON200.ErrorMessage
		}
		require.FailNowf(tt, "the certificate request ended in the wrong status", "want %v, got %s: %s", want, status, msg)
	}
	return res
}

func describeRequest(res *api.GetCertificateRequestResponse) string {
	r := res.JSON200
	return fmt.Sprintf("%s (state %q, pending message %q, last updated %s)",
		r.Status, deref(r.State), deref(r.PendingMessage), r.UpdatedAt.Format(time.RFC3339))
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}
