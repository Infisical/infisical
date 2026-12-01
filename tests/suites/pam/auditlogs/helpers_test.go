package auditlogs_test

import (
	"bytes"
	"encoding/json"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func requireStatus(t *testing.T, want, got int, body []byte) {
	t.Helper()
	require.Equalf(t, want, got, "body: %s", apierr.Body(body))
}

// event waits for the single event of the type whose metadata holds value under key.
func event(t *testing.T, tn *harness.Tenant, eventType, key, value string) fixture.AuditEvent {
	t.Helper()
	events := fixture.WaitForAuditEvents(t, tn, eventType, 1, func(e fixture.AuditEvent) bool { return e.Metadata[key] == value })
	require.Lenf(t, events, 1, "%s audit events with %s %s", eventType, key, value)
	return events[0]
}

func requireNoSecret(t *testing.T, e fixture.AuditEvent, secrets ...string) {
	t.Helper()
	raw, err := json.Marshal(e)
	require.NoError(t, err)
	for _, s := range secrets {
		require.NotContains(t, string(raw), s)
	}
}

// newAccount creates an account on a template without policies, whose offline gateway is never dialled.
func newAccount(t *testing.T, tn *harness.Tenant, gw pam.Gateway) pam.Account {
	t.Helper()
	return pam.NewAccount(t, tn, fixture.OpenPostgresTarget(t, tn), pam.NewFolder(t, tn),
		pam.NewTemplate(t, tn, gw, pam.WithPolicies(map[string]any{})))
}

func reveal(t *testing.T, p *harness.Principal, acct pam.Account) {
	t.Helper()
	res, err := p.API.GetPamAccountCredentialsWithResponse(t.Context(), acct.ID, api.GetPamAccountCredentialsJSONRequestBody{})
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
}

func mustUUID(t *testing.T, s string) uuid.UUID {
	t.Helper()
	v, err := uuid.Parse(s)
	require.NoError(t, err)
	return v
}

func jsonBody(t *testing.T, v any) *bytes.Reader {
	t.Helper()
	raw, err := json.Marshal(v)
	require.NoError(t, err)
	return bytes.NewReader(raw)
}
