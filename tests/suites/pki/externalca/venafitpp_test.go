package externalca_test

import (
	"context"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/venafitpp"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/pki"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/infra/fakenet"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/Infisical/infisical/tests/internal/spec"
	"github.com/Infisical/infisical/tests/internal/wait"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

const venafiPolicyDN = `\VED\Policy\Harness`

func venafiTppCA(t *testing.T, tn *harness.Tenant, proj *pki.Project) (pki.CA, *venafitpp.ControlPlane) {
	t.Helper()
	conn := fixture.NewAppConnection(t, tn, fixture.VenafiTppOAuthAppConnection)
	tpp := venafitpp.Open(t, conn.FakenetAdmin(t), conn.Nonce())
	body := api.CreateVenafiTppCertificateAuthorityV1JSONRequestBody{
		ProjectId: &proj.ID,
		Name:      "venafi-" + id.Short(),
		Status:    api.CreateVenafiTppCertificateAuthorityV1JSONBodyStatusActive,
	}
	body.Configuration.AppConnectionId = conn.ID
	body.Configuration.PolicyDN = venafiPolicyDN
	res, err := tn.Admin.API.CreateVenafiTppCertificateAuthorityV1WithResponse(t.Context(), body)
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "creating a Venafi TPP CA returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return pki.CA{ID: res.JSON200.Id}, tpp
}

func venafiTppRetrievals(t *testing.T, tpp *venafitpp.ControlPlane) int {
	t.Helper()
	n := 0
	for _, c := range tpp.State(t).Certificates {
		n += c.Retrievals
	}
	return n
}

func waitVenafiPending(t *testing.T, o orderIssuer, requestID string, opts ...wait.Option) *api.GetCertificateRequestResponse {
	t.Helper()
	reqID, err := uuid.Parse(requestID)
	require.NoError(t, err)
	if len(opts) == 0 {
		opts = []wait.Option{wait.Timeout(orderWait)}
	}
	got := pki.Poll(t, "the request to wait on Venafi TPP", func(ctx context.Context) (*api.GetCertificateRequestResponse, int, []byte, error) {
		return pki.ReadResponse(ctx, func(ctx context.Context) (*api.GetCertificateRequestResponse, error) {
			return o.Operator.API.GetCertificateRequestWithResponse(ctx, reqID)
		})
	}, func(res *api.GetCertificateRequestResponse) bool {
		if res.JSON200 == nil {
			return false
		}
		waiting := res.JSON200.PendingMessage != nil && strings.HasPrefix(*res.JSON200.PendingMessage, "Waiting for Venafi TPP")
		return waiting || res.JSON200.Status != api.GetCertificateRequest200JSONResponseBodyStatusPending
	}, opts...)
	require.Equalf(t, api.GetCertificateRequest200JSONResponseBodyStatusPending, got.JSON200.Status, "error: %v", got.JSON200.ErrorMessage)
	require.NotNil(t, got.JSON200.PendingMessage)
	return got
}

func cancelVenafiRequest(t *testing.T, o orderIssuer, requestID string) {
	t.Helper()
	reqID, err := uuid.Parse(requestID)
	require.NoError(t, err)
	res, err := o.Operator.API.CancelCertificateRequestWithResponse(t.Context(), reqID)
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "cancelling returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
}

func TestVenafiTppCA_Issue(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should issue under the CA's policy after polling retrieve, then revoke the token it used", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		ca, tpp := venafiTppCA(t, tn, proj)
		o := newOrderIssuer(t, proj, ca)
		name := id.Short() + ".venafi.test"
		mark := tpp.Mark(t)

		// Action
		res := o.order(t, pki.ServerCertificate(name))

		// Assert
		got := o.Settled(t, res.JSON200.CertificateRequestId)
		require.Equal(t, api.GetCertificateRequest200JSONResponseBodyStatusIssued, got.JSON200.Status, "error: %v", got.JSON200.ErrorMessage)
		leaf := pki.ParseLeaf(t, *got.JSON200.Certificate)
		require.NoError(t, leaf.CheckSignatureFrom(pki.ParseLeaf(t, tpp.State(t).Root)))
		stored := tpp.State(t).Certificates[venafiPolicyDN+`\`+name]
		require.NotNil(t, stored)
		require.Equal(t, 2, stored.Retrievals)
		tpp.ExpectEvent[venafitpp.TokenRevoked](t, nil, fakenet.Since(mark))
	})

	t.Run("should keep the request pending with a waiting message while Venafi TPP works, then issue after a single submit", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, "A certificate Venafi TPP has not finished is waited for between runs of the job rather than inside one, so the request has to show what it waits for and the vendor must be asked once.")

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		ca, tpp := venafiTppCA(t, tn, proj)
		o := newOrderIssuer(t, proj, ca)
		name := id.Short() + ".venafi.test"

		// Action
		res := o.order(t, pki.ServerCertificate(name))
		waiting := waitVenafiPending(t, o, res.JSON200.CertificateRequestId)

		// Assert
		require.Contains(t, *waiting.JSON200.PendingMessage, venafiPolicyDN+`\`+name)
		got := o.Settled(t, res.JSON200.CertificateRequestId)
		require.Equal(t, api.GetCertificateRequest200JSONResponseBodyStatusIssued, got.JSON200.Status, "error: %v", got.JSON200.ErrorMessage)
		require.NotNil(t, got.JSON200.Certificate)
		require.NotNil(t, got.JSON200.CertificateId)
		state := tpp.State(t)
		require.Len(t, state.Submissions, 1)
		require.Equal(t, 5, state.Submissions[0].WorkToDoTimeout)
		require.GreaterOrEqual(t, state.Certificates[venafiPolicyDN+`\`+name].Retrievals, 2)
		require.Equal(t, 5, state.Certificates[venafiPolicyDN+`\`+name].RetrieveWorkToDoTimeout)
	})

	t.Run("should retry a certificate request Venafi TPP refused with 429, then issue after a single accepted submit", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, "A 429 means Venafi TPP refused the request before acting on it, so retrying can't order a second certificate, while failing would drop a request that only hit a rate limit.")

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		ca, tpp := venafiTppCA(t, tn, proj)
		o := newOrderIssuer(t, proj, ca)
		tpp.Fail(t, http.MethodPost, tpp.RequestPath(), http.StatusTooManyRequests, fakenet.Times(1))

		// Action
		res := o.order(t, pki.ServerCertificate(id.Short()+".venafi.test"))
		got := o.Settled(t, res.JSON200.CertificateRequestId)

		// Assert
		require.Equal(t, api.GetCertificateRequest200JSONResponseBodyStatusIssued, got.JSON200.Status, "error: %v", got.JSON200.ErrorMessage)
		require.Len(t, tpp.State(t).Submissions, 1)
		refused := 0
		for _, c := range tpp.Calls(t) {
			if c.Path == tpp.RequestPath() && c.Status == http.StatusTooManyRequests {
				refused++
			}
		}
		require.Equal(t, 1, refused)
	})

	t.Run("should submit a second request and reach its own wait while another waits on Venafi TPP", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, "Issuance runs one job at a time across the instance, so a request waiting on the vendor must not hold the worker while others queue behind it.")

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		ca, tpp := venafiTppCA(t, tn, proj)
		tpp.Seed(t, venafitpp.SeedRetrieve(venafitpp.RetrieveNever))
		o := newOrderIssuer(t, proj, ca)
		first := o.order(t, pki.ServerCertificate(id.Short()+".venafi.test")).JSON200.CertificateRequestId
		waitVenafiPending(t, o, first)
		secondName := id.Short() + ".venafi.test"

		// Action
		second := o.order(t, pki.ServerCertificate(secondName)).JSON200.CertificateRequestId
		secondWaiting := waitVenafiPending(t, o, second, wait.Timeout(90*time.Second))

		// Assert
		require.Contains(t, *secondWaiting.JSON200.PendingMessage, secondName)
		require.Len(t, tpp.State(t).Submissions, 2)
		cancelVenafiRequest(t, o, first)
		cancelVenafiRequest(t, o, second)
	})

	t.Run("should end a cancelled request as failed with no certificate and stop asking Venafi TPP for it", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, "A cancelled request must stop polling the vendor, or it keeps spending the worker on a certificate nobody wants.")

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		ca, tpp := venafiTppCA(t, tn, proj)
		tpp.Seed(t, venafitpp.SeedRetrieve(venafitpp.RetrieveNever))
		o := newOrderIssuer(t, proj, ca)
		res := o.order(t, pki.ServerCertificate(id.Short()+".venafi.test"))
		waitVenafiPending(t, o, res.JSON200.CertificateRequestId)

		// Action
		cancelVenafiRequest(t, o, res.JSON200.CertificateRequestId)

		// Assert
		got := o.Settled(t, res.JSON200.CertificateRequestId)
		require.Equal(t, api.GetCertificateRequest200JSONResponseBodyStatusFailed, got.JSON200.Status)
		require.NotNil(t, got.JSON200.ErrorMessage)
		require.True(t, strings.HasPrefix(*got.JSON200.ErrorMessage, "Cancelled by user"), "error: %s", *got.JSON200.ErrorMessage)
		require.Nil(t, got.JSON200.Certificate)
		require.Nil(t, got.JSON200.CertificateId)
		atCancel := venafiTppRetrievals(t, tpp)
		require.Never(t, func() bool { return venafiTppRetrievals(t, tpp) != atCancel }, 15*time.Second, time.Second,
			"Venafi TPP was asked for the certificate after the request was cancelled")
	})

	t.Run("should fail the request when the certificate's public key differs from the request's key", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, "Installing a certificate for a key Infisical does not hold would hand the user a certificate that cannot be used with the key it generated.")

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		ca, tpp := venafiTppCA(t, tn, proj)
		tpp.Seed(t, venafitpp.SeedRetrieve(venafitpp.RetrieveOtherKey))
		o := newOrderIssuer(t, proj, ca)

		// Action
		res := o.order(t, pki.ServerCertificate(id.Short()+".venafi.test"))

		// Assert
		got := o.Settled(t, res.JSON200.CertificateRequestId)
		require.Equal(t, api.GetCertificateRequest200JSONResponseBodyStatusFailed, got.JSON200.Status)
		require.NotNil(t, got.JSON200.ErrorMessage)
		require.Contains(t, *got.JSON200.ErrorMessage, "public key doesn't match this request's key")
		require.Nil(t, got.JSON200.Certificate)
		require.Nil(t, got.JSON200.CertificateId)
	})

	t.Run("should keep waiting through a Venafi TPP sign-in outage, then issue after a single submit", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, "A vendor outage during the wait is temporary; failing the request would drop a certificate Venafi TPP is about to issue, and submitting again would order a second one.")

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		ca, tpp := venafiTppCA(t, tn, proj)
		o := newOrderIssuer(t, proj, ca)
		res := o.order(t, pki.ServerCertificate(id.Short()+".venafi.test"))
		waitVenafiPending(t, o, res.JSON200.CertificateRequestId)
		tpp.Fail(t, http.MethodPost, tpp.OAuthPath(), http.StatusServiceUnavailable, fakenet.Times(3))

		// Action
		got := o.Settled(t, res.JSON200.CertificateRequestId)

		// Assert
		require.Equal(t, api.GetCertificateRequest200JSONResponseBodyStatusIssued, got.JSON200.Status, "error: %v", got.JSON200.ErrorMessage)
		outage := 0
		for _, c := range tpp.Calls(t) {
			if c.Path == tpp.OAuthPath() && c.Status == http.StatusServiceUnavailable {
				outage++
			}
		}
		require.Positive(t, outage, "the sign-in outage was never hit")
		require.Len(t, tpp.State(t).Submissions, 1)
	})

	t.Run("should fail once without a second submit when Venafi TPP accepts a request without a certificate DN", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, "Without the DN the certificate cannot be retrieved, and submitting again would only create another certificate that cannot be retrieved.")

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		ca, tpp := venafiTppCA(t, tn, proj)
		tpp.Seed(t, venafitpp.SeedOmitCertificateDN())
		o := newOrderIssuer(t, proj, ca)

		// Action
		res := o.order(t, pki.ServerCertificate(id.Short()+".venafi.test"))

		// Assert
		got := o.Settled(t, res.JSON200.CertificateRequestId)
		require.Equal(t, api.GetCertificateRequest200JSONResponseBodyStatusFailed, got.JSON200.Status)
		require.NotNil(t, got.JSON200.ErrorMessage)
		require.Contains(t, *got.JSON200.ErrorMessage, "returned neither a certificate nor its DN")
		require.Len(t, tpp.State(t).Submissions, 1)
	})
}
