package externalca_test

import (
	"encoding/hex"
	"net/http"
	"net/url"
	"path"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/clients/api"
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

// orderWait is how long a request waits for its certificate from an external CA.
// Infisical issues those one at a time across the instance, so parallel external CA
// tests queue behind each other well past the default 30 seconds.
const orderWait = 2 * time.Minute

type orderIssuer struct{ pki.Orderer }

func newOrderIssuer(t *testing.T, proj *pki.Project, ca pki.CA) orderIssuer {
	t.Helper()
	return orderIssuerOn(t, proj, pki.NewProfile(t, proj, ca, pki.NewPolicy(t, proj, pki.AllowAll(t))))
}

// orderIssuerOn is an orderIssuer on a profile the test built itself.
func orderIssuerOn(t *testing.T, proj *pki.Project, profile pki.Profile) orderIssuer {
	t.Helper()
	return orderIssuer{pki.NewOrderer(t, proj, profile, wait.Timeout(orderWait))}
}

// order requests a certificate and returns the response, which for an external CA
// carries a request rather than a certificate.
func (o orderIssuer) order(t *testing.T, body api.CreateCertificateJSONRequestBody) *api.CreateCertificateResponse {
	t.Helper()
	res := pki.Request(t, o.Operator, o.App, o.Profile, body)
	require.NotNilf(t, res.JSON200, "ordering a certificate returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return res
}

func TestCertificateOrder_Create(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should return a pending request and then issue a certificate from the upstream CA", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, "The API order flow for every external CA: the response carries a request, and the certificate arrives later.")

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		ca, up, _ := pki.NewCloudflareAcmeCA(t, proj)
		o := newOrderIssuer(t, proj, ca)
		name := id.Short() + ".order.test"

		// Action
		res := o.order(t, pki.ServerCertificate(name))

		// Assert
		require.Nil(t, res.JSON200.Certificate)
		got := o.Settled(t, res.JSON200.CertificateRequestId)
		require.Equal(t, api.GetCertificateRequest200JSONResponseBodyStatusIssued, got.JSON200.Status, "error: %v", got.JSON200.ErrorMessage)
		require.NotNil(t, got.JSON200.CertificateId)
		require.NotNil(t, got.JSON200.Certificate)
		leaf := pki.ParseLeaf(t, *got.JSON200.Certificate)
		require.Equal(t, []string{name}, leaf.DNSNames)
		issued := up.State(t).Issued
		require.Len(t, issued, 1)
		require.Equal(t, issued[0].Serial, hex.EncodeToString(leaf.SerialNumber.Bytes()))
	})

	t.Run("should fail the request with a readable message when the upstream CA refuses", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		ca, up, _ := pki.NewCloudflareAcmeCA(t, proj)
		up.Fail(t, http.MethodPost, "/*", http.StatusForbidden,
			fakenet.Body(`{"type":"urn:ietf:params:acme:error:unauthorized","detail":"this account may not order certificates","status":403}`))
		o := newOrderIssuer(t, proj, ca)

		// Action
		res := o.order(t, pki.ServerCertificate(id.Short()+".order.test"))

		// Assert
		got := o.Settled(t, res.JSON200.CertificateRequestId)
		require.Equal(t, api.GetCertificateRequest200JSONResponseBodyStatusFailed, got.JSON200.Status)
		require.NotNil(t, got.JSON200.ErrorMessage)
		require.Equal(t, "Certificate issuance failed: this account may not order certificates", *got.JSON200.ErrorMessage)
		require.Nil(t, got.JSON200.CertificateId)
		require.Empty(t, up.State(t).Issued)
	})

	t.Run("should retry a server error on a later run instead of inside the job, then issue", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, "Retrying a 5xx inside the job sleeps up to 75 seconds on the instance's one issuance worker, stalling every other organization's external CA issuance, while failing on the first 5xx would drop orders a busy CA asks to retry.")

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		ca, up, _ := pki.NewCloudflareAcmeCA(t, proj)
		o := newOrderIssuer(t, proj, ca)
		dir, err := url.Parse(up.DirectoryURL())
		require.NoError(t, err)
		directoryFetches := func() int { return up.Received(t, http.MethodGet, dir.Path) }
		beforeClean := directoryFetches()
		o.issue(t, pki.ServerCertificate(id.Short()+".clean-order.test"))
		perRun := directoryFetches() - beforeClean
		require.Positive(t, perRun)
		up.Fail(t, http.MethodPost, "/*", http.StatusServiceUnavailable, fakenet.Times(1),
			fakenet.Body(`{"type":"urn:ietf:params:acme:error:serverInternal","detail":"the CA is busy, retry later","status":503}`))
		before := directoryFetches()

		// Action
		res := o.order(t, pki.ServerCertificate(id.Short()+".order.test"))

		// Assert
		got := o.Settled(t, res.JSON200.CertificateRequestId)
		require.Equal(t, api.GetCertificateRequest200JSONResponseBodyStatusIssued, got.JSON200.Status, "error: %v", got.JSON200.ErrorMessage)
		require.Equal(t, 2*perRun, directoryFetches()-before,
			"the busy answer was retried on the job's next run, which starts over from the directory")
	})

	t.Run("should retry the certificate download in place after the order was finalized, without a second order", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, "Once the CA has finalized an order the certificate exists, so a busy answer on its download is retried on the same order rather than failing a certificate the CA already issued.")

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		ca, up, _ := pki.NewCloudflareAcmeCA(t, proj)
		dir, err := url.Parse(up.DirectoryURL())
		require.NoError(t, err)
		scope := path.Dir(dir.Path)
		up.Fail(t, http.MethodPost, scope+"/certs/*", http.StatusServiceUnavailable, fakenet.Times(1),
			fakenet.Body(`{"type":"urn:ietf:params:acme:error:serverInternal","detail":"the CA is busy, retry later","status":503}`))
		o := newOrderIssuer(t, proj, ca)

		// Action
		res := o.order(t, pki.ServerCertificate(id.Short()+".order.test"))

		// Assert
		got := o.Settled(t, res.JSON200.CertificateRequestId)
		require.Equal(t, api.GetCertificateRequest200JSONResponseBodyStatusIssued, got.JSON200.Status, "error: %v", got.JSON200.ErrorMessage)
		require.Equal(t, 1, up.Received(t, http.MethodPost, scope+"/new-order"), "no second order was placed")
	})

	t.Run("should retry an authorization fetch in place once the order exists, without a second order", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, "Some CAs don't reuse a pending order, so restarting the job after the order exists would leave it behind and spend new-order quota; one request uses one CA order.")

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		ca, up, _ := pki.NewCloudflareAcmeCA(t, proj)
		dir, err := url.Parse(up.DirectoryURL())
		require.NoError(t, err)
		scope := path.Dir(dir.Path)
		up.Fail(t, http.MethodPost, scope+"/authz/*", http.StatusServiceUnavailable, fakenet.Times(1),
			fakenet.Body(`{"type":"urn:ietf:params:acme:error:serverInternal","detail":"the CA is busy, retry later","status":503}`))
		o := newOrderIssuer(t, proj, ca)

		// Action
		res := o.order(t, pki.ServerCertificate(id.Short()+".order.test"))

		// Assert
		got := o.Settled(t, res.JSON200.CertificateRequestId)
		require.Equal(t, api.GetCertificateRequest200JSONResponseBodyStatusIssued, got.JSON200.Status, "error: %v", got.JSON200.ErrorMessage)
		require.Equal(t, 1, up.Received(t, http.MethodPost, scope+"/new-order"), "no second order was placed")
	})

	t.Run("should fail without a second order when the CA keeps erroring after the order was finalized", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, "Once the CA has finalized an order the certificate may already exist, so retrying with a new order would issue a duplicate and spend the account's issuance limits.")

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		ca, up, _ := pki.NewCloudflareAcmeCA(t, proj)
		dir, err := url.Parse(up.DirectoryURL())
		require.NoError(t, err)
		scope := path.Dir(dir.Path)
		up.Fail(t, http.MethodPost, scope+"/certs/*", http.StatusServiceUnavailable,
			fakenet.Body(`{"type":"urn:ietf:params:acme:error:serverInternal","detail":"the CA is busy, retry later","status":503}`))
		o := newOrderIssuer(t, proj, ca)

		// Action
		res := o.order(t, pki.ServerCertificate(id.Short()+".order.test"))

		// Assert
		got := o.Settled(t, res.JSON200.CertificateRequestId)
		require.Equal(t, api.GetCertificateRequest200JSONResponseBodyStatusFailed, got.JSON200.Status)
		require.NotNil(t, got.JSON200.ErrorMessage)
		require.Contains(t, *got.JSON200.ErrorMessage, "may already be issued")
		require.Equal(t, 1, up.Received(t, http.MethodPost, scope+"/new-order"), "no second order was placed")
	})

	t.Run("should retry when the upstream CA drops the connection, then issue", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, "A dropped connection to the CA is temporary; failing on it would drop the order and show the user an internal error.")

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		ca, up, _ := pki.NewCloudflareAcmeCA(t, proj)
		o := newOrderIssuer(t, proj, ca)
		dir, err := url.Parse(up.DirectoryURL())
		require.NoError(t, err)
		directoryFetches := func() int { return up.Received(t, http.MethodGet, dir.Path) }
		beforeClean := directoryFetches()
		o.issue(t, pki.ServerCertificate(id.Short()+".clean-order.test"))
		perRun := directoryFetches() - beforeClean
		require.Positive(t, perRun)
		up.Fail(t, http.MethodPost, "/*", http.StatusServiceUnavailable, fakenet.Times(1), fakenet.Hangup())
		before := directoryFetches()

		// Action
		res := o.order(t, pki.ServerCertificate(id.Short()+".order.test"))

		// Assert
		got := o.Settled(t, res.JSON200.CertificateRequestId)
		require.Equal(t, api.GetCertificateRequest200JSONResponseBodyStatusIssued, got.JSON200.Status, "error: %v", got.JSON200.ErrorMessage)
		require.Equal(t, 2*perRun, directoryFetches()-before,
			"the dropped connection was retried on the job's next run, which starts over from the directory")
	})

	t.Run("should refuse validity dates with a message to pass ttl and create no request or upstream order", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, "An external CA sets the validity itself, so accepting the dates would issue a certificate with dates the caller did not ask for.")

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		ca, up, _ := pki.NewCloudflareAcmeCA(t, proj)
		o := newOrderIssuer(t, proj, ca)
		body := pki.ServerCertificate(id.Short() + ".dated-order.test")
		body.Attributes.Ttl = nil
		body.Attributes.NotAfter = new(time.Now().Add(30 * 24 * time.Hour).UTC().Format(time.RFC3339))

		// Action
		res := pki.Request(t, o.Operator, o.App, o.Profile, body)

		// Assert
		require.Equalf(t, http.StatusBadRequest, res.StatusCode(), "answered: %s", apierr.Body(res.Body))
		require.Equal(t, "This profile's certificate authority sets the validity dates itself, so it doesn't accept notBefore or notAfter. Remove them and pass ttl.", apierr.Message(res.Body))
		require.Zero(t, pki.Requests(t, proj, o.Profile))
		require.Empty(t, up.State(t).Orders)
	})
}

func orderRequestID(t *testing.T, res *api.CreateCertificateResponse) uuid.UUID {
	t.Helper()
	reqID, err := uuid.Parse(res.JSON200.CertificateRequestId)
	require.NoError(t, err)
	return reqID
}
