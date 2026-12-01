package webaccess_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/Infisical/infisical/tests/internal/wait"
	"github.com/coder/websocket"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

const (
	invalidTicketCode   websocket.StatusCode = 4001
	invalidTicketReason                      = "Invalid or expired ticket"
	terminatedReason                         = "This session was terminated"
)

// The gateway bundled in the image does not advertise output masking.
var withoutOutputMasking = pam.WithPolicies(map[string]any{})

func requireStatus(t *testing.T, want, got int, body []byte) {
	t.Helper()
	require.Equalf(t, want, got, "body: %s", apierr.Body(body))
}

func newAccount(t *testing.T, tn *harness.Tenant, gw pam.Gateway, opts ...pam.Option) pam.Account {
	t.Helper()
	return pam.NewAccount(t, tn, fixture.OpenPostgresTarget(t, tn), pam.NewFolder(t, tn), pam.NewTemplate(t, tn, gw, opts...))
}

// newOfflineAccount suits tests that never reach the WebSocket's gateway dial.
func newOfflineAccount(t *testing.T, tn *harness.Tenant, opts ...pam.Option) pam.Account {
	t.Helper()
	return newAccount(t, tn, pam.NewOfflineGateway(t, tn), append([]pam.Option{withoutOutputMasking}, opts...)...)
}

func pamUser(t *testing.T, tn *harness.Tenant, folder pam.Folder, role api.AddPamFolderUserMemberJSONBodyRole) *harness.Principal {
	t.Helper()
	u := tn.NewUser(t, harness.WithName("u"+id.Short()))
	ids := []uuid.UUID{u.ID}
	product, err := tn.Admin.API.AddPamProductUserMembersWithResponse(t.Context(), api.AddPamProductUserMembersJSONRequestBody{
		Role: api.AddPamProductUserMembersJSONBodyRoleMember, UserIds: &ids,
	})
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, product.StatusCode(), product.Body)
	if role == "" {
		return u
	}
	res, err := tn.Admin.API.AddPamFolderUserMemberWithResponse(t.Context(), folder.ID, u.ID,
		api.AddPamFolderUserMemberJSONRequestBody{Role: role})
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
	return u
}

func requestTicket(t *testing.T, c *api.ClientWithResponses, acct pam.Account, body api.PamSessionWebAccessTicketJSONRequestBody) *api.PamSessionWebAccessTicketResponse {
	t.Helper()
	res, err := c.PamSessionWebAccessTicketWithResponse(t.Context(), acct.ID, body)
	require.NoError(t, err)
	return res
}

func ticket(t *testing.T, c *api.ClientWithResponses, acct pam.Account) string {
	t.Helper()
	res := requestTicket(t, c, acct, api.PamSessionWebAccessTicketJSONRequestBody{})
	requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
	return res.JSON200.Ticket
}

var errDialed = errors.New("dialed a WebSocket instead of sending the request")

// wsDialer opens a WebSocket to the request the generated client built instead of sending it.
type wsDialer struct {
	conn *websocket.Conn
	err  error
}

func (d *wsDialer) Do(req *http.Request) (*http.Response, error) {
	d.conn, _, d.err = websocket.Dial(req.Context(), req.URL.String(), &websocket.DialOptions{HTTPHeader: req.Header})
	return nil, errDialed
}

// dial opens the web access socket the way the browser does: no credentials but the ticket.
func dial(t *testing.T, tn *harness.Tenant, accountID uuid.UUID, ticket string) *websocket.Conn {
	t.Helper()
	d := &wsDialer{}
	_, err := tn.Anonymous(t, api.WithHTTPClient(d)).PamSessionWebAccessWithResponse(t.Context(), accountID,
		&api.PamSessionWebAccessParams{Ticket: ticket})
	require.ErrorIs(t, err, errDialed)
	require.NoError(t, d.err)
	d.conn.SetReadLimit(1 << 20)
	t.Cleanup(func() { _ = d.conn.CloseNow() })
	return d.conn
}

type serverMessage struct {
	Type         string           `json:"type"`
	ID           string           `json:"id"`
	ConnectionID string           `json:"connectionId"`
	Data         json.RawMessage  `json:"data"`
	Reason       string           `json:"reason"`
	Error        string           `json:"error"`
	Rows         []map[string]any `json:"rows"`
}

func read(ctx context.Context, conn *websocket.Conn) (serverMessage, error) {
	_, raw, err := conn.Read(ctx)
	if err != nil {
		return serverMessage{}, err
	}
	var msg serverMessage
	if err := json.Unmarshal(raw, &msg); err != nil {
		return serverMessage{}, err
	}
	return msg, nil
}

func readUntil(t *testing.T, conn *websocket.Conn, msgType string, timeout time.Duration) serverMessage {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), timeout)
	defer cancel()
	seen := []string{}
	for {
		msg, err := read(ctx, conn)
		require.NoErrorf(t, err, "waiting for a %q message after %v", msgType, seen)
		if msg.Type == msgType {
			return msg
		}
		seen = append(seen, msg.Type+" "+string(msg.Data)+msg.Reason+msg.Error)
	}
}

func send(t *testing.T, conn *websocket.Conn, msg map[string]any) {
	t.Helper()
	raw, err := json.Marshal(msg)
	require.NoError(t, err)
	require.NoError(t, conn.Write(t.Context(), websocket.MessageText, raw))
}

func closeFrame(t *testing.T, conn *websocket.Conn, timeout time.Duration) websocket.CloseError {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), timeout)
	defer cancel()
	for {
		_, err := read(ctx, conn)
		if err == nil {
			continue
		}
		var ce websocket.CloseError
		require.Truef(t, errors.As(err, &ce), "the socket ended without a close frame: %v", err)
		return ce
	}
}

func query(t *testing.T, conn *websocket.Conn, sql string) serverMessage {
	t.Helper()
	send(t, conn, map[string]any{"type": "open-connection", "id": uuid.NewString()})
	opened := readUntil(t, conn, "connection-opened", 30*time.Second)
	send(t, conn, map[string]any{"type": "query", "id": uuid.NewString(), "connectionId": opened.ConnectionID, "sql": sql})
	return readUntil(t, conn, "query-result", 30*time.Second)
}

func openSession(t *testing.T, tn *harness.Tenant, p *harness.Principal, acct pam.Account, body api.PamSessionWebAccessTicketJSONRequestBody) *websocket.Conn {
	t.Helper()
	res := requestTicket(t, p.API, acct, body)
	requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
	conn := dial(t, tn, acct.ID, res.JSON200.Ticket)
	readUntil(t, conn, "ready", 60*time.Second)
	return conn
}

type session struct {
	ID           uuid.UUID  `json:"id"`
	AccountID    *uuid.UUID `json:"accountId"`
	AccountName  string     `json:"accountName"`
	UserID       *uuid.UUID `json:"userId"`
	IdentityID   *uuid.UUID `json:"identityId"`
	ActorEmail   string     `json:"actorEmail"`
	GatewayID    *uuid.UUID `json:"gatewayId"`
	Reason       *string    `json:"reason"`
	Status       string     `json:"status"`
	AccessMethod string     `json:"accessMethod"`
	EndedAt      *time.Time `json:"endedAt"`
}

func getSession(t *testing.T, c *api.ClientWithResponses, sessionID uuid.UUID) session {
	t.Helper()
	res, err := c.GetPamSessionWithResponse(t.Context(), sessionID)
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
	var out struct {
		Session session `json:"session"`
	}
	require.NoError(t, json.Unmarshal(res.Body, &out))
	return out.Session
}

func listSessionIDs(t *testing.T, c *api.ClientWithResponses) []uuid.UUID {
	t.Helper()
	res, err := c.ListPamSessionsWithResponse(t.Context(), &api.ListPamSessionsParams{})
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
	ids := []uuid.UUID{}
	for _, s := range res.JSON200.Sessions {
		ids = append(ids, s.Id)
	}
	return ids
}

func onlySession(t *testing.T, tn *harness.Tenant, status string) session {
	t.Helper()
	var s session
	wait.Until(t, "the web access session to be "+status, func() bool {
		ids := listSessionIDs(t, tn.Admin.API)
		if len(ids) != 1 {
			return false
		}
		s = getSession(t, tn.Admin.API, ids[0])
		return s.Status == status
	})
	return s
}
