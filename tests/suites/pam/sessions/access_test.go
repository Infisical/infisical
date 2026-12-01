package sessions_test

import (
	"crypto/x509"
	"encoding/pem"
	"net/http"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func requirePEMCertificate(t *testing.T, text *string) {
	t.Helper()
	require.NotNil(t, text)
	block, _ := pem.Decode([]byte(*text))
	require.NotNilf(t, block, "not PEM: %q", *text)
	_, err := x509.ParseCertificate(block.Bytes)
	require.NoError(t, err)
}

func TestPamAccountAccess_Session(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should open an active session through the relay and return relay and gateway certificates when the account is named by its path", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		acct := newAccount(t, tn, gw.Gateway)

		// Action
		res := access(t, tn.Admin.API, map[string]any{"path": acct.Path()})

		// Assert
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		body := res.JSON200
		require.Equal(t, gw.RelayHost, *body.RelayHost)
		require.Equal(t, gw.ID.String(), *body.GatewayId)
		require.Equal(t, acct.Username, (*body.Metadata)["username"])
		requirePEMCertificate(t, body.RelayClientCertificate)
		requirePEMCertificate(t, body.RelayServerCertificateChain)
		requirePEMCertificate(t, body.GatewayClientCertificate)
		requirePEMCertificate(t, body.GatewayServerCertificateChain)
		require.NotEmpty(t, *body.RelayClientPrivateKey)
		require.NotEmpty(t, *body.GatewayClientPrivateKey)
		s := getSession(t, tn.Admin.API, uuid.MustParse(body.SessionId))
		require.Equal(t, "active", s.Status)
		require.Equal(t, acct.ID, *s.AccountID)
		require.Equal(t, gw.ID, *s.GatewayID)
		require.Equal(t, tn.Admin.ID, *s.UserID)
		require.WithinDuration(t, time.Now().Add(time.Hour), s.ExpiresAt, time.Minute)
	})

	t.Run("should open a session through a real gateway connected to a real relay", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewGateway(t, tn)
		acct := newAccount(t, tn, gw, withoutOutputMasking)

		// Action
		res := access(t, tn.Admin.API, map[string]any{"path": acct.Path()})

		// Assert
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		require.Equal(t, gw.ID.String(), *res.JSON200.GatewayId)
		require.Equal(t, "active", sessionStatus(t, tn, uuid.MustParse(res.JSON200.SessionId)))
	})

	t.Run("should cap the session at the template's max session duration when a longer duration is asked for", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		acct := newAccount(t, tn, gw.Gateway, pam.WithPolicies(map[string]any{"max-session-duration": 600}))

		// Action
		res := access(t, tn.Admin.API, map[string]any{"path": acct.Path(), "duration": "5h"})

		// Assert
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		s := getSession(t, tn.Admin.API, uuid.MustParse(res.JSON200.SessionId))
		require.WithinDuration(t, time.Now().Add(10*time.Minute), s.ExpiresAt, time.Minute)
	})

	t.Run("should keep a shorter duration than the template's max", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		acct := newAccount(t, tn, gw.Gateway)

		// Action
		res := access(t, tn.Admin.API, map[string]any{"path": acct.Path(), "duration": "2m"})

		// Assert
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		s := getSession(t, tn.Admin.API, uuid.MustParse(res.JSON200.SessionId))
		require.WithinDuration(t, time.Now().Add(2*time.Minute), s.ExpiresAt, 30*time.Second)
	})

	t.Run("should refuse with 400 and open no session when the duration cannot be parsed", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		acct := newAccount(t, tn, gw.Gateway)

		// Action
		res := access(t, tn.Admin.API, map[string]any{"path": acct.Path(), "duration": "soon"})

		// Assert
		requireStatus(t, http.StatusBadRequest, res.StatusCode(), res.Body)
		require.Equal(t, "Invalid duration format", apierr.Message(res.Body))
		require.Empty(t, listSessionIDs(t, tn.Admin.API, nil))
	})

	t.Run("should record the reason when the template requires one and it is given", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		acct := newAccount(t, tn, gw.Gateway, pam.WithPolicies(map[string]any{"require-reason": true}))

		// Action
		res := access(t, tn.Admin.API, map[string]any{"path": acct.Path(), "reason": "  INC-42 failover  "})

		// Assert
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		require.Equal(t, "INC-42 failover", *getSession(t, tn.Admin.API, uuid.MustParse(res.JSON200.SessionId)).Reason)
	})
}

func TestPamAccountAccess_Refusals(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should refuse with 400 and open no session when the template requires a reason and none is given", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		acct := newAccount(t, tn, gw.Gateway, pam.WithPolicies(map[string]any{"require-reason": true}))

		// Action
		res := access(t, tn.Admin.API, map[string]any{"path": acct.Path(), "reason": "   "})

		// Assert
		requireStatus(t, http.StatusBadRequest, res.StatusCode(), res.Body)
		require.Equal(t, "A reason is required to access this account", apierr.Message(res.Body))
		require.Empty(t, listSessionIDs(t, tn.Admin.API, nil))
	})

	t.Run("should challenge for MFA and open no session when the template requires MFA and no MFA session is given", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		acct := newAccount(t, tn, gw.Gateway, pam.WithPolicies(map[string]any{"require-mfa": true}))

		// Action
		res := access(t, tn.Admin.API, map[string]any{"path": acct.Path()})

		// Assert
		requireStatus(t, http.StatusBadRequest, res.StatusCode(), res.Body)
		require.Equal(t, "MFA verification required to access this account", apierr.Message(res.Body))
		require.Empty(t, listSessionIDs(t, tn.Admin.API, nil))
	})

	t.Run("should refuse with 400 when the MFA session id was never issued", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		acct := newAccount(t, tn, gw.Gateway, pam.WithPolicies(map[string]any{"require-mfa": true}))

		// Action
		res := access(t, tn.Admin.API, map[string]any{"path": acct.Path(), "mfaSessionId": uuid.NewString()})

		// Assert
		requireStatus(t, http.StatusBadRequest, res.StatusCode(), res.Body)
		require.Equal(t, "MFA session not found or expired", apierr.Message(res.Body))
		require.Empty(t, listSessionIDs(t, tn.Admin.API, nil))
	})

	t.Run("should refuse a machine identity with 403 when the template requires MFA", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		acct := newAccount(t, tn, gw.Gateway, pam.WithPolicies(map[string]any{"require-mfa": true}))
		mi := tn.NewMachineIdentity(t)
		member, err := tn.Admin.API.AddPamProductIdentityMemberWithResponse(t.Context(), mi.ID,
			api.AddPamProductIdentityMemberJSONRequestBody{Role: "member"})
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, member.StatusCode(), member.Body)
		connector, err := tn.Admin.API.AddPamFolderIdentityMemberWithResponse(t.Context(), acct.Folder.ID, mi.ID,
			api.AddPamFolderIdentityMemberJSONRequestBody{Role: "connector"})
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, connector.StatusCode(), connector.Body)

		// Action
		res := access(t, mi.API, map[string]any{"path": acct.Path()})

		// Assert
		requireStatus(t, http.StatusForbidden, res.StatusCode(), res.Body)
		require.Contains(t, apierr.Message(res.Body), "requires MFA verification, which machine identities cannot perform")
		require.Empty(t, listSessionIDs(t, tn.Admin.API, nil))
	})

	t.Run("should answer 404 when the folder in the path does not exist", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		missing := "folder-" + id.Short()

		// Action
		res := access(t, tn.Admin.API, map[string]any{"path": missing + "/account"})

		// Assert
		requireStatus(t, http.StatusNotFound, res.StatusCode(), res.Body)
		require.Equal(t, "Folder '"+missing+"' not found", apierr.Message(res.Body))
	})

	t.Run("should answer 404 when the account does not exist in the folder", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		folder := pam.NewFolder(t, tn)

		// Action
		res := access(t, tn.Admin.API, map[string]any{"path": folder.Name + "/nobody"})

		// Assert
		requireStatus(t, http.StatusNotFound, res.StatusCode(), res.Body)
		require.Equal(t, "Account 'nobody' not found in folder '"+folder.Name+"'", apierr.Message(res.Body))
	})

	t.Run("should refuse with 400 when the path has no folder separator", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)

		// Action
		res := access(t, tn.Admin.API, map[string]any{"path": "no-separator"})

		// Assert
		requireStatus(t, http.StatusBadRequest, res.StatusCode(), res.Body)
		require.Equal(t, "Path must be in the format 'folderName/accountName'", apierr.Message(res.Body))
	})

	t.Run("should answer 404 and open no session when the path names another organization's account", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn, other := h.NewTenant(t), h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		acct := newAccount(t, tn, gw.Gateway)

		// Action
		res := access(t, other.Admin.API, map[string]any{"path": acct.Path()})

		// Assert
		requireStatus(t, http.StatusNotFound, res.StatusCode(), res.Body)
		require.Equal(t, "Folder '"+acct.Folder.Name+"' not found", apierr.Message(res.Body))
		require.Empty(t, listSessionIDs(t, tn.Admin.API, nil))
	})

	t.Run("should refuse with 403 and open no session for a product member with no membership on the folder", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		acct := newAccount(t, tn, gw.Gateway)
		outsider := pamUser(t, tn, acct.Folder, "")

		// Action
		res := access(t, outsider.API, map[string]any{"path": acct.Path()})

		// Assert
		requireStatus(t, http.StatusForbidden, res.StatusCode(), res.Body)
		require.Empty(t, listSessionIDs(t, tn.Admin.API, nil))
	})

	t.Run("should refuse with 403 and open no session for the folder's auditor, who may view sessions but not launch them", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		acct := newAccount(t, tn, gw.Gateway)
		auditor := pamUser(t, tn, acct.Folder, api.AddPamFolderUserMemberJSONBodyRoleAuditor)

		// Action
		res := access(t, auditor.API, map[string]any{"path": acct.Path()})

		// Assert
		requireStatus(t, http.StatusForbidden, res.StatusCode(), res.Body)
		require.Empty(t, listSessionIDs(t, tn.Admin.API, nil))
	})

	t.Run("should open a session for the folder's connector and record them as its actor", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		acct := newAccount(t, tn, gw.Gateway)
		connector := pamUser(t, tn, acct.Folder, api.AddPamFolderUserMemberJSONBodyRoleConnector)

		// Action
		res := access(t, connector.API, map[string]any{"path": acct.Path()})

		// Assert
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		s := getSession(t, tn.Admin.API, uuid.MustParse(res.JSON200.SessionId))
		require.Equal(t, connector.ID, *s.UserID)
		require.Equal(t, connector.Email, s.ActorEmail)
	})

	t.Run("should refuse with 400 and open no session when the template masks output and the account's gateway does not advertise masking", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewOfflineGateway(t, tn)
		acct := newAccount(t, tn, gw)

		// Action
		res := access(t, tn.Admin.API, map[string]any{"path": acct.Path()})

		// Assert
		requireStatus(t, http.StatusBadRequest, res.StatusCode(), res.Body)
		require.Equal(t, "Gateway '"+gw.Name+"' must be updated to the latest version before it can enforce this account's output masking",
			apierr.Message(res.Body))
		require.Empty(t, listSessionIDs(t, tn.Admin.API, nil))
	})

	t.Run("should refuse with 400 when the account's gateway never connected and the template does not mask output", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		pam.NewConnectedGateway(t, tn)
		gw := pam.NewOfflineGateway(t, tn)
		acct := newAccount(t, tn, gw, withoutOutputMasking)

		// Action
		res := access(t, tn.Admin.API, map[string]any{"path": acct.Path()})

		// Assert
		requireStatus(t, http.StatusBadRequest, res.StatusCode(), res.Body)
		require.Equal(t, "Gateway has no configured connection transport", apierr.Message(res.Body))
	})

	t.Run("should refuse with 400 when the account's gateway has no relay", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		pam.NewConnectedGateway(t, tn)
		gw := newRelaylessGateway(t, tn)
		acct := newAccount(t, tn, gw)

		// Action
		res := access(t, tn.Admin.API, map[string]any{"path": acct.Path()})

		// Assert
		requireStatus(t, http.StatusBadRequest, res.StatusCode(), res.Body)
		require.Equal(t, "Gateway has no configured connection transport", apierr.Message(res.Body))
	})
}

// The gateway bundled in the image does not advertise output masking.
var withoutOutputMasking = pam.WithPolicies(map[string]any{})

func newRelaylessGateway(t *testing.T, tn *harness.Tenant) pam.Gateway {
	t.Helper()
	gw := pam.NewOfflineGateway(t, tn)
	agent := pam.EnrollGateway(t, tn, gw.ID)
	_, err := agent.GatewayHeartbeatWithBodyWithResponse(t.Context(), "application/json",
		jsonBody(t, map[string]any{"capabilities": map[string]any{"outputMasking": true}}))
	require.NoError(t, err)
	return gw
}
