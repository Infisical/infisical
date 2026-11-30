package scep_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture/pki"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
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
			require.Equalf(t, scep.PENDING, got.status, "the renewal sent again was not answered PENDING: %s", got.failInfo)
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
		require.Equalf(t, scep.PENDING, resent.status, "the renewal sent as a new transaction was not answered PENDING: %s", resent.failInfo)
		require.Equal(t, []string{r.requestID}, r.heldRequests(t))
		approved, err := r.approver.API.ApproveCertRequestApprovalRequestWithResponse(t.Context(), pki.ApprovalFor(t, r.p.app, r.requestID), api.ApproveCertRequestApprovalRequestJSONRequestBody{})
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, approved.StatusCode(), "approving: %s", apierr.Body(approved.Body))
		issued := pki.WaitRequest(t, tn.Admin, r.requestID, []api.GetCertificateRequest200JSONResponseBodyStatus{api.GetCertificateRequest200JSONResponseBodyStatusIssued})
		require.NotNil(t, issued.JSON200.Certificate)

		// Action
		got := r.p.poll(t, again, r.signer)

		// Assert
		require.Equalf(t, scep.SUCCESS, got.status, "polling the new transaction failed: %s", got.failInfo)
		require.Equal(t, pki.ParseLeaf(t, *issued.JSON200.Certificate).Raw, got.cert.Raw)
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
		require.Equalf(t, scep.SUCCESS, fresh.status, "the new enrollment was not issued: %s", fresh.failInfo)
		require.Equalf(t, scep.PENDING, renewed.status, "the renewal was not held: %s", renewed.failInfo)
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
	require.Equalf(t, scep.PENDING, got.status, "the renewal was not held: %s", got.failInfo)

	r := heldRenewal{p: p, approver: approver, signer: signer, req: req}
	held := r.heldRequests(t)
	require.Len(t, held, 1)
	r.requestID = held[0]
	return r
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
