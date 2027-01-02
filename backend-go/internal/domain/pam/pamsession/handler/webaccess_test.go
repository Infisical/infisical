package handler_test

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/pamsession/handler"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type noAudit struct{}

func (noAudit) Record(context.Context, *auth.Identity, *audit.RecordInput) {}

type noExports struct{}

func (noExports) QueueChunkExport(context.Context, uuid.UUID, uuid.UUID, int) error { return nil }

// fakeTickets holds one ticket; release, when set, delays Consume until it is closed.
type fakeTickets struct {
	userID, code string
	payload      []byte
	release      chan struct{}
	consumed     int
}

func (f *fakeTickets) Consume(_ context.Context, userID, code string) ([]byte, error) {
	if f.release != nil {
		<-f.release
	}
	if userID != f.userID || code != f.code || f.consumed > 0 {
		return nil, nil
	}
	f.consumed++
	return f.payload, nil
}

func newWebAccessServer(t *testing.T, tickets *fakeTickets) *httptest.Server {
	t.Helper()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	mux := chi.NewRouter()
	ew := httpx.NewErrorWriter(logger)
	r := route.NewRouter(mux, &route.Hooks{
		WriteError: ew.Write,
		Auth: func(route.AuthSpec) func(http.Handler) http.Handler {
			return func(http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
					ew.Write(w, req, errutil.Unauthorized("Token missing"))
				})
			}
		},
	}, nil)
	r.Route("/api/v1/pam/accounts", handler.New(nil, noAudit{}, noExports{}, tickets).RegisterWebAccess)
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv
}

func dialWebAccess(t *testing.T, srv *httptest.Server, accountID uuid.UUID, ticket string) *websocket.Conn {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	url := "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/v1/pam/accounts/" + accountID.String() + "/web-access?ticket=" + ticket
	conn, res, err := websocket.Dial(ctx, url, nil)
	if err != nil {
		t.Fatal(err)
	}
	if res.Body != nil {
		_ = res.Body.Close()
	}
	return conn
}

func closeStatus(t *testing.T, conn *websocket.Conn) (websocket.StatusCode, string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	for {
		_, _, err := conn.Read(ctx)
		if err == nil {
			continue
		}
		var ce websocket.CloseError
		if !errors.As(err, &ce) {
			t.Fatalf("want close frame, got %v", err)
		}
		return ce.Code, ce.Reason
	}
}

func ticketFor(accountID uuid.UUID) *fakeTickets {
	payload, _ := json.Marshal(map[string]any{"accountId": accountID.String()})
	return &fakeTickets{userID: uuid.NewString(), code: "123456", payload: payload}
}

func TestWebAccessWithoutUpgradeExplainsItself(t *testing.T) {
	srv := newWebAccessServer(t, &fakeTickets{})
	res, err := http.Get(srv.URL + "/api/v1/pam/accounts/" + uuid.NewString() + "/web-access?ticket=x")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = res.Body.Close() }()
	var body map[string]string
	if err := json.NewDecoder(res.Body).Decode(&body); err != nil || res.StatusCode != http.StatusOK || body["message"] == "" {
		t.Fatalf("status %d body %v err %v", res.StatusCode, body, err)
	}
}

func TestWebAccessRequiresTicket(t *testing.T) {
	srv := newWebAccessServer(t, &fakeTickets{})
	res, err := http.Get(srv.URL + "/api/v1/pam/accounts/" + uuid.NewString() + "/web-access")
	if err != nil {
		t.Fatal(err)
	}
	_ = res.Body.Close()
	if res.StatusCode != http.StatusUnprocessableEntity {
		t.Fatalf("status %d", res.StatusCode)
	}
}

func TestWebAccessRefusesBadTickets(t *testing.T) {
	accountID := uuid.New()
	tickets := ticketFor(accountID)
	srv := newWebAccessServer(t, tickets)
	for name, ticket := range map[string]string{
		"no separator": "abc",
		"unknown code": tickets.userID + ":000000",
	} {
		t.Run(name, func(t *testing.T) {
			code, reason := closeStatus(t, dialWebAccess(t, srv, accountID, ticket))
			if code != 4001 || reason != "Invalid or expired ticket" {
				t.Fatalf("close %d %q", code, reason)
			}
		})
	}
	t.Run("ticket for another account", func(t *testing.T) {
		code, _ := closeStatus(t, dialWebAccess(t, srv, uuid.New(), tickets.userID+":"+tickets.code))
		if code != 4001 {
			t.Fatalf("close %d", code)
		}
		code, _ = closeStatus(t, dialWebAccess(t, srv, accountID, tickets.userID+":"+tickets.code))
		if code != 4001 {
			t.Fatalf("a consumed ticket must not be reusable, close %d", code)
		}
	})
}

func TestWebAccessValidTicketReportsUnavailableSession(t *testing.T) {
	accountID := uuid.New()
	tickets := ticketFor(accountID)
	srv := newWebAccessServer(t, tickets)
	code, _ := closeStatus(t, dialWebAccess(t, srv, accountID, tickets.userID+":"+tickets.code))
	if code != websocket.StatusInternalError || tickets.consumed != 1 {
		t.Fatalf("close %d consumed %d", code, tickets.consumed)
	}
}

func TestWebAccessClosesWhenPreAuthBufferOverflows(t *testing.T) {
	accountID := uuid.New()
	tickets := ticketFor(accountID)
	tickets.release = make(chan struct{})
	srv := newWebAccessServer(t, tickets)
	conn := dialWebAccess(t, srv, accountID, tickets.userID+":"+tickets.code)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	for range 11 {
		if err := conn.Write(ctx, websocket.MessageText, []byte("hello")); err != nil {
			break
		}
	}
	code, reason := closeStatus(t, conn)
	close(tickets.release)
	if code != 4008 || reason != "Pre-auth buffer exceeded" {
		t.Fatalf("close %d %q", code, reason)
	}
}

func TestWebAccessClosesWhenPreAuthBytesOverflow(t *testing.T) {
	accountID := uuid.New()
	tickets := ticketFor(accountID)
	tickets.release = make(chan struct{})
	srv := newWebAccessServer(t, tickets)
	conn := dialWebAccess(t, srv, accountID, tickets.userID+":"+tickets.code)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	chunk := make([]byte, 40*1024)
	for range 2 {
		if err := conn.Write(ctx, websocket.MessageBinary, chunk); err != nil {
			break
		}
	}
	code, _ := closeStatus(t, conn)
	close(tickets.release)
	if code != 4008 {
		t.Fatalf("close %d", code)
	}
}
