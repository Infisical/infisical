package acme_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture/pki"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/stretchr/testify/require"
)

func TestAcmeEnrollment_Clear(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should refuse registering with the profile's EAB credentials once ACME enrollment is cleared", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		p := newAcmeProfile(t, tn)
		clearAcmeEnrollment(t, p)
		c := p.client(t)

		// Action
		res := c.Register(t, p.eab)

		// Assert
		require.Equalf(t, http.StatusBadRequest, res.Status, "registering answered: %s", apierr.Body(res.Body))
		prob := res.Problem(t)
		require.Equal(t, "urn:ietf:params:acme:error:externalAccountRequired", prob.Type)
		require.Equal(t, "External account binding is not configured", prob.Detail)
		requireNoAccount(t, c)
	})

	t.Run("should refuse new orders from an account registered before ACME enrollment was cleared", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		p := newAcmeProfile(t, tn)
		c := p.registered(t)
		clearAcmeEnrollment(t, p)

		// Action
		res := c.Post(t, c.NewOrderURL(), map[string]any{"identifiers": []identifier{{Type: "dns", Value: domain("cleared")}}})

		// Assert
		requireProblem(t, res, http.StatusForbidden, "unauthorized", enrollmentNotEnabled)
		require.Empty(t, listOrders(t, c), "the refused order was still created")
	})

	t.Run("should refuse answering a challenge and finalizing an order started before ACME enrollment was cleared", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		p := newAcmeProfile(t, tn)
		site := siteName{newSite(t, tn)}
		readyName := site.Name("ready")
		c, ready := readyOrder(t, p, site, readyName)
		o := c.NewOrder(t, domain("www"))
		ch := c.Authorization(t, o.Authorizations[0]).Challenge(t, "http-01")
		clearAcmeEnrollment(t, p)

		// Action
		challenge := c.Post(t, ch.URL, map[string]any{})
		finalize := c.Finalize(t, ready.Finalize, newCSR(t, readyName))

		// Assert
		requireProblem(t, challenge, http.StatusForbidden, "unauthorized", enrollmentNotEnabled)
		requireProblem(t, finalize, http.StatusForbidden, "unauthorized", enrollmentNotEnabled)
		require.Equal(t, "pending", c.Authorization(t, o.Authorizations[0]).Challenge(t, "http-01").Status, "the refused challenge was still queued for validation")
		after := c.Order(t, ready.URL)
		require.Equal(t, "ready", after.Status, "the refused finalize still moved the order")
		require.Empty(t, after.Certificate, "the refused finalize still issued a certificate")
	})

	t.Run("should still serve a certificate issued before ACME enrollment was cleared", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		p := newAcmeProfile(t, tn)
		c := p.registered(t)
		site := newSite(t, tn)
		name := site.Name("www")
		o := c.NewOrder(t, name)
		passHTTP01(t, c, site, o.Authorizations)
		waitOrder(t, c, o.URL, "ready")
		issued := issue(t, c, o, newCSR(t, name))
		valid := c.Order(t, o.URL)
		clearAcmeEnrollment(t, p)

		// Action
		cert := pki.ParseLeaf(t, c.Certificate(t, valid.Certificate))

		// Assert
		require.Equal(t, issued.SerialNumber.String(), cert.SerialNumber.String())
	})

	t.Run("should accept orders from an existing account again once ACME enrollment is re-enabled", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		p := newAcmeProfile(t, tn)
		c := p.registered(t)
		clearAcmeEnrollment(t, p)
		pki.EnableACME(t, p.app, p.profile, api.SetPkiApplicationAcmeEnrollmentJSONRequestBody{})

		// Action
		o := c.NewOrder(t, domain("again"))

		// Assert
		require.Equal(t, "pending", o.Status)
	})
}

func TestAcmeEnrollment_RotateEab(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should refuse the old EAB secret and register with the new one once it is rotated", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		p := newAcmeProfile(t, tn)

		// Action
		res, err := tn.Admin.API.RotatePkiApplicationAcmeEabSecretWithResponse(t.Context(), p.app.ID, p.profile.ID)
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "rotating the EAB secret: %s", apierr.Body(res.Body))

		// Assert
		rotated := pki.RevealEAB(t, p.app, p.profile)
		require.NotEqual(t, p.eab.Secret, rotated.Secret)
		old := p.client(t)
		require.Equal(t, "Invalid external account binding JWS signature", old.Register(t, p.eab).Problem(t).Detail)
		requireNoAccount(t, old)
		p.client(t).MustRegister(t, rotated)
	})
}

const enrollmentNotEnabled = "ACME enrollment is not enabled for this application"

// clearAcmeEnrollment turns ACME enrollment off for the profile's application.
func clearAcmeEnrollment(t *testing.T, p acmeProfile) {
	t.Helper()
	res, err := p.tn.Admin.API.ClearPkiApplicationAcmeEnrollmentWithResponse(t.Context(), p.app.ID, p.profile.ID)
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, res.StatusCode(), "clearing ACME enrollment: %s", apierr.Body(res.Body))
}

// requireNoAccount requires that the server kept no account for the client's key, which the client's
// own AccountURL cannot show: it is set only when registering succeeds.
func requireNoAccount(t *testing.T, c *acmeClient) {
	t.Helper()
	requireProblem(t, lookup(t, c), http.StatusNotFound, "accountDoesNotExist", "ACME account not found")
}
