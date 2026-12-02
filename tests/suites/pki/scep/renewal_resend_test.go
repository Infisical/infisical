package scep_test

import (
	"crypto/x509"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture/pki"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/google/uuid"
	"github.com/smallstep/scep"
	"github.com/stretchr/testify/require"
)

func TestScepEnrollment_RenewalHeldResend(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	for _, tc := range []struct {
		name    string
		msgType scep.MessageType
	}{
		{"a RenewalReq", scep.RenewalReq},
		{"a PKCSReq signed by the issued certificate", scep.PKCSReq},
	} {
		t.Run("should answer PENDING again and raise no second request when the device sends "+tc.name+" again while it waits for approval", func(t *testing.T) {
			t.Parallel()

			// Setup
			tn := h.NewTenant(t)
			r := newHeldRenewal(t, tn, tc.msgType)

			// Action
			got := readCertRep(t, r.p.post(t, r.req.msg.Raw), r.req, r.signer)

			// Assert
			require.Equalf(t, scep.PENDING, got.status, "the renewal sent again was not answered PENDING: %s", got)
			require.Equal(t, []string{r.requestID}, r.heldRequests(t))
		})
	}

	t.Run("should deliver the approved certificate to a poll under the new transaction when the device starts one for a renewal that waits", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		r := newHeldRenewal(t, tn, scep.RenewalReq)
		again := underNewTransaction(t, r.req, r.signer)
		resent := readCertRep(t, r.p.post(t, again.msg.Raw), again, r.signer)
		require.Equalf(t, scep.PENDING, resent.status, "the renewal sent as a new transaction was not answered PENDING: %s", resent)
		require.Equal(t, []string{r.requestID}, r.heldRequests(t))
		issued, _ := r.approve(t, tn)

		// Action
		got := r.p.poll(t, again, r.signer)

		// Assert
		require.Equalf(t, scep.SUCCESS, got.status, "polling the new transaction failed: %s", got)
		require.Equal(t, issued.Raw, got.cert.Raw)
	})

	t.Run("should refuse a renewal for another key while one waits for approval and raise no second request", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		r := newHeldRenewal(t, tn, scep.RenewalReq)
		other := r.p.csrRequest(t, scep.RenewalReq, r.signer, r.signer.cert.Subject.CommonName, "")

		// Action
		status, body := r.p.send(t, other.msg.Raw)

		// Assert
		require.Equal(t, http.StatusBadRequest, status)
		require.Equal(t, "A renewal of this certificate is already waiting for approval.", apierr.Message(body))
		require.Equal(t, []string{r.requestID}, r.heldRequests(t))
	})

	for _, tc := range []struct {
		name    string
		msgType scep.MessageType
		resend  func(t *testing.T, r heldRenewal) request
	}{
		{"a RenewalReq again", scep.RenewalReq, func(_ *testing.T, r heldRenewal) request { return r.req }},
		{"a PKCSReq signed by the issued certificate again", scep.PKCSReq, func(_ *testing.T, r heldRenewal) request { return r.req }},
		{"the renewal again as a new transaction", scep.RenewalReq, func(t *testing.T, r heldRenewal) request { return underNewTransaction(t, r.req, r.signer) }},
	} {
		t.Run("should return the approved certificate and raise no second request when the device sends "+tc.name+" after approval", func(t *testing.T) {
			t.Parallel()

			// Setup
			tn := h.NewTenant(t)
			r := newHeldRenewal(t, tn, tc.msgType)
			issued, _ := r.approve(t, tn)
			before := r.requests(t)
			again := tc.resend(t, r)

			// Action
			got := readCertRep(t, r.p.post(t, again.msg.Raw), again, r.signer)

			// Assert
			require.Equalf(t, scep.SUCCESS, got.status, "the renewal sent again was not answered SUCCESS: %s", got)
			require.Equal(t, issued.Raw, got.cert.Raw)
			require.Equal(t, before, r.requests(t))
		})
	}

	t.Run("should hold a new request when the device renews again with the same key, signed by the certificate it was renewed to", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		r := newHeldRenewal(t, tn, scep.RenewalReq)
		issued, _ := r.approve(t, tn)
		renewed := device{key: r.req.key, cert: issued}
		again := request{msg: message(t, scep.RenewalReq, r.req.ra, renewed, r.req.msg.CSR), ra: r.req.ra, key: r.req.key}
		require.Equal(t, r.req.msg.TransactionID, again.msg.TransactionID)

		// Action
		got := readCertRep(t, r.p.post(t, again.msg.Raw), again, renewed)

		// Assert
		require.Equalf(t, scep.PENDING, got.status, "the second renewal was not held: %s", got)
		held := r.heldRequests(t)
		require.Len(t, held, 1)
		require.NotEqual(t, r.requestID, held[0])
	})

	t.Run("should hold a new request when the device renews with another key after approval, signed by the certificate that was renewed", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		r := newHeldRenewal(t, tn, scep.RenewalReq)
		_, _ = r.approve(t, tn)
		again := r.p.csrRequest(t, scep.RenewalReq, r.signer, "held-renewal.example.com", "")

		// Action
		got := readCertRep(t, r.p.post(t, again.msg.Raw), again, r.signer)

		// Assert
		require.Equalf(t, scep.PENDING, got.status, "the renewal for another key was not held: %s", got)
		held := r.heldRequests(t)
		require.Len(t, held, 1)
		require.NotEqual(t, r.requestID, held[0])
	})

	t.Run("should return the second renewal's certificate and raise no third request when the device renewed twice from one certificate and sends the second renewal again", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		r := newHeldRenewal(t, tn, scep.RenewalReq)
		_, _ = r.approve(t, tn)
		second := r.holdAgain(t, r.p.csrRequest(t, scep.RenewalReq, r.signer, "held-renewal.example.com", ""), r.signer)
		issued, _ := second.approve(t, tn)
		before := r.requests(t)

		// Action
		got := readCertRep(t, r.p.post(t, second.req.msg.Raw), second.req, r.signer)

		// Assert
		require.Equalf(t, scep.SUCCESS, got.status, "the second renewal sent again was not answered SUCCESS: %s", got)
		require.Equal(t, issued.Raw, got.cert.Raw)
		require.Equal(t, before, r.requests(t))
	})

	t.Run("should hold a new request when the device sends a renewal again after the certificate it was renewed to is revoked", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		r := newHeldRenewal(t, tn, scep.RenewalReq)
		_, certID := r.approve(t, tn)
		revoked := pki.RevokeRequest(t, tn.Admin, certID, api.RevokeCertificateJSONBodyRevocationReasonKEYCOMPROMISE)
		require.NotNilf(t, revoked.JSON200, "revoking returned %d: %s", revoked.StatusCode(), apierr.Body(revoked.Body))

		// Action
		got := readCertRep(t, r.p.post(t, r.req.msg.Raw), r.req, r.signer)

		// Assert
		require.Equalf(t, scep.PENDING, got.status, "the renewal sent again was not held: %s", got)
		held := r.heldRequests(t)
		require.Len(t, held, 1)
		require.NotEqual(t, r.requestID, held[0])
	})

	t.Run("should return the latest certificate for the key when the device renewed twice with one key and sends the first renewal again", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		r := newHeldRenewal(t, tn, scep.RenewalReq)
		first, _ := r.approve(t, tn)
		renewed := device{key: r.req.key, cert: first}
		second := r.holdAgain(t, request{msg: message(t, scep.RenewalReq, r.req.ra, renewed, r.req.msg.CSR), ra: r.req.ra, key: r.req.key}, renewed)
		latest, _ := second.approve(t, tn)
		before := r.requests(t)

		// Action
		got := readCertRep(t, r.p.post(t, r.req.msg.Raw), r.req, r.signer)

		// Assert
		require.Equalf(t, scep.SUCCESS, got.status, "the first renewal sent again was not answered SUCCESS: %s", got)
		require.Equal(t, latest.Raw, got.cert.Raw)
		require.Equal(t, before, r.requests(t))
	})

	t.Run("should return the certificate that replaced a revoked one when the device sends the renewal again", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		r := newHeldRenewal(t, tn, scep.RenewalReq)
		_, certID := r.approve(t, tn)
		revoked := pki.RevokeRequest(t, tn.Admin, certID, api.RevokeCertificateJSONBodyRevocationReasonKEYCOMPROMISE)
		require.NotNilf(t, revoked.JSON200, "revoking returned %d: %s", revoked.StatusCode(), apierr.Body(revoked.Body))
		replacement, _ := r.holdAgain(t, r.req, r.signer).approve(t, tn)
		before := r.requests(t)

		// Action
		got := readCertRep(t, r.p.post(t, r.req.msg.Raw), r.req, r.signer)

		// Assert
		require.Equalf(t, scep.SUCCESS, got.status, "the renewal sent again was not answered SUCCESS: %s", got)
		require.Equal(t, replacement.Raw, got.cert.Raw)
		require.Equal(t, before, r.requests(t))
	})

	t.Run("should hold a new request when the device sends a renewal again after a rejection", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		r := newHeldRenewal(t, tn, scep.RenewalReq)
		rejected, err := r.approver.API.RejectCertRequestApprovalRequestWithResponse(t.Context(), pki.ApprovalFor(t, r.p.app, r.requestID), api.RejectCertRequestApprovalRequestJSONRequestBody{})
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, rejected.StatusCode(), "rejecting: %s", apierr.Body(rejected.Body))
		pki.WaitRequest(t, tn.Admin, r.requestID, []api.GetCertificateRequest200JSONResponseBodyStatus{api.GetCertificateRequest200JSONResponseBodyStatusRejected})

		// Action
		got := readCertRep(t, r.p.post(t, r.req.msg.Raw), r.req, r.signer)

		// Assert
		require.Equalf(t, scep.PENDING, got.status, "the renewal sent again was not held: %s", got)
		held := r.heldRequests(t)
		require.Len(t, held, 1)
		require.NotEqual(t, r.requestID, held[0])
	})
}

func TestScepEnrollment_RenewalPolicy(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should hold a RenewalReq but issue a new enrollment at once when only a Renewal policy covers the profile", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		p := newScepProfile(t, tn, staticChallenge("testpassword123"))
		signer := p.mustEnroll(t, "renewal-policy.example.com", "testpassword123")
		approver := pki.NewMember(t, p.app, "app-admin", "admin")
		pki.NewOperationApprovalPolicy(t, p.app, p.profile, "renewal", approver.ID)

		// Action
		fresh, _ := p.enroll(t, newDevice(t, "fresh-device.example.com"), "fresh-device.example.com", "testpassword123")
		renewed, _ := p.renew(t, signer, "renewal-policy.example.com")

		// Assert
		require.Equalf(t, scep.SUCCESS, fresh.status, "the new enrollment was not issued: %s", fresh)
		require.Equalf(t, scep.PENDING, renewed.status, "the renewal was not held: %s", renewed)
		require.Len(t, heldRenewal{p: p}.heldRequests(t), 1)
	})
}

// heldRenewal is a renewal of an enrolled device's certificate that the profile answered
// PENDING because an approval policy holds it, with the certificate request it made.
type heldRenewal struct {
	p         scepProfile
	approver  *harness.Principal
	signer    device
	req       request
	requestID string
}

func newHeldRenewal(t *testing.T, tn *harness.Tenant, msgType scep.MessageType) heldRenewal {
	t.Helper()
	p := newScepProfile(t, tn, staticChallenge("testpassword123"))
	signer := p.mustEnroll(t, "held-renewal.example.com", "testpassword123")
	approver := pki.NewMember(t, p.app, "app-admin", "admin")
	pki.NewApprovalPolicy(t, p.app, p.profile, pki.UserApprover(approver.ID))
	req := p.csrRequest(t, msgType, signer, "held-renewal.example.com", "")
	got := readCertRep(t, p.post(t, req.msg.Raw), req, signer)
	require.Equalf(t, scep.PENDING, got.status, "the renewal was not held: %s", got)

	r := heldRenewal{p: p, approver: approver, signer: signer, req: req}
	held := r.heldRequests(t)
	require.Len(t, held, 1)
	r.requestID = held[0]
	return r
}

// approve approves the held renewal and returns the certificate issued for it, with its ID.
func (r heldRenewal) approve(t *testing.T, tn *harness.Tenant) (*x509.Certificate, uuid.UUID) {
	t.Helper()
	approved, err := r.approver.API.ApproveCertRequestApprovalRequestWithResponse(t.Context(), pki.ApprovalFor(t, r.p.app, r.requestID), api.ApproveCertRequestApprovalRequestJSONRequestBody{})
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, approved.StatusCode(), "approving: %s", apierr.Body(approved.Body))
	issued := pki.WaitRequest(t, tn.Admin, r.requestID, []api.GetCertificateRequest200JSONResponseBodyStatus{api.GetCertificateRequest200JSONResponseBodyStatusIssued})
	require.NotNil(t, issued.JSON200.Certificate)
	require.NotNil(t, issued.JSON200.CertificateId)
	return pki.ParseLeaf(t, *issued.JSON200.Certificate), uuid.MustParse(*issued.JSON200.CertificateId)
}

// holdAgain sends req signed by signer after the held renewal was decided, requires it to be
// held as a new request, and returns that held renewal.
func (r heldRenewal) holdAgain(t *testing.T, req request, signer device) heldRenewal {
	t.Helper()
	got := readCertRep(t, r.p.post(t, req.msg.Raw), req, signer)
	require.Equalf(t, scep.PENDING, got.status, "the renewal was not held: %s", got)
	held := r.heldRequests(t)
	require.Len(t, held, 1)
	next := r
	next.signer, next.req, next.requestID = signer, req, held[0]
	return next
}

// heldRequests lists the profile's certificate requests that wait for approval.
func (r heldRenewal) heldRequests(t *testing.T) []string {
	t.Helper()
	var out []string
	for _, req := range pki.ProfileRequests(t, r.p.project, r.p.profile).JSON200.CertificateRequests {
		if req.Status == api.SearchCertificateRequests200JSONResponseBodyCertificateRequestsStatusPendingApproval {
			out = append(out, req.Id)
		}
	}
	return out
}

// requests lists the IDs of all the profile's certificate requests.
func (r heldRenewal) requests(t *testing.T) []string {
	t.Helper()
	var out []string
	for _, req := range pki.ProfileRequests(t, r.p.project, r.p.profile).JSON200.CertificateRequests {
		out = append(out, req.Id)
	}
	return out
}
