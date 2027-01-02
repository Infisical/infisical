package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"unicode/utf8"

	"github.com/coder/websocket"
	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/pamsession/models"
	"github.com/infisical/api/internal/domain/pam/pamsession/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/httpx/ws"
	"github.com/infisical/api/internal/platform/validate"
)

// WebAccessTickets consumes the one-time ticket a browser presents when it opens a web access socket.
type WebAccessTickets interface {
	// Consume returns the ticket's payload, or nil when the ticket is unknown, expired or already used.
	Consume(ctx context.Context, userID, code string) ([]byte, error)
}

// Web access socket close codes (pam-session-router.ts).
const (
	closeInvalidTicket websocket.StatusCode = 4001
	closeUnavailable   websocket.StatusCode = websocket.StatusInternalError
)

var hostPattern = regexp.MustCompile(`^[A-Za-z0-9.:_-]+$`)

type (
	accessReq struct {
		Body struct {
			Path                 string  `json:"path" validate:"required" doc:"Account path in the format 'folderName/accountName'"`
			Reason               *string `json:"reason" doc:"Optional reason for the session"`
			Duration             *string `json:"duration" doc:"Session duration (e.g. '1h', '30m'). Capped at the account's max session duration."`
			MFASessionID         *string `json:"mfaSessionId" validate:"omitempty,max=64" doc:"MFA session ID from a completed MFA verification"`
			DeviceVerificationID *string `json:"deviceVerificationId" validate:"omitempty,uuid" doc:"A passed device check from POST /api/v1/pam/device-verifications."`
			AccessMethod         string  `json:"accessMethod" validate:"omitempty,oneof=web cli" enum:"web,cli" doc:"Access method (cli or web)"`
			TargetHost           *string `json:"targetHost" doc:"Target host to connect to, for accounts that allow multiple hosts"`
		}
	}
	accessRes struct {
		SessionID                     string            `json:"sessionId"`
		AccountType                   string            `json:"accountType"`
		Metadata                      map[string]string `json:"metadata,omitempty"`
		GatewayID                     string            `json:"gatewayId,omitempty"`
		RelayHost                     string            `json:"relayHost,omitempty"`
		DirectAddress                 string            `json:"directAddress,omitempty"`
		RelayClientCertificate        string            `json:"relayClientCertificate,omitempty"`
		RelayClientPrivateKey         string            `json:"relayClientPrivateKey,omitempty"`
		RelayServerCertificateChain   string            `json:"relayServerCertificateChain,omitempty"`
		GatewayClientCertificate      string            `json:"gatewayClientCertificate,omitempty"`
		GatewayClientPrivateKey       string            `json:"gatewayClientPrivateKey,omitempty"`
		GatewayServerCertificateChain string            `json:"gatewayServerCertificateChain,omitempty"`
		SessionDurationMs             int64             `json:"sessionDurationMs"`
	}
	ticketReq struct {
		AccountID string `path:"accountId" validate:"uuid" doc:"The ID of the account"`
		Body      struct {
			Reason               *string `json:"reason" doc:"Optional reason for the session"`
			MFASessionID         *string `json:"mfaSessionId" validate:"omitempty,max=64" doc:"MFA session ID from a completed MFA verification"`
			DeviceVerificationID *string `json:"deviceVerificationId" validate:"omitempty,uuid" doc:"A passed device check from POST /api/v1/pam/device-verifications."`
			SelectedHost         *string `json:"selectedHost" doc:"Target host to connect to, for accounts that allow multiple hosts"`
		}
	}
	ticketRes struct {
		Ticket string `json:"ticket"`
	}
	webAccessReq struct {
		AccountID string  `path:"accountId" validate:"uuid" doc:"The ID of the account"`
		Ticket    *string `query:"ticket" validate:"required" doc:"WebSocket authentication ticket"`
	}
)

// trimmedMax trims a text field in place and checks its length in characters, like z.string().trim().max(n).
func trimmedMax(value *string, field string, maxLen int) error {
	if value == nil {
		return nil
	}
	*value = strings.TrimSpace(*value)
	if utf8.RuneCountInString(*value) > maxLen {
		return errutil.Issues(errutil.TooBig(errutil.SizeString, maxLen, "", field))
	}
	return nil
}

func validateReason(reason *string) error {
	if err := trimmedMax(reason, "reason", 1000); err != nil {
		return err
	}
	if reason != nil && validate.ContainsLogUnsafeCharactersMultiline(*reason) {
		return errutil.Invalid(validate.LogUnsafeTextMessage, "reason")
	}
	return nil
}

func validateHost(host *string, field string) error {
	if err := trimmedMax(host, field, 255); err != nil {
		return err
	}
	if host != nil && !hostPattern.MatchString(*host) {
		issue := errutil.InvalidString("regex", field)
		issue.Message = "Must be a valid hostname or IP address"
		return errutil.Issues(issue)
	}
	return nil
}

func isUserSession(actor *auth.Identity) bool {
	return actor.AuthMode == auth.AuthModeJWT || actor.AuthMode == auth.AuthModeOAuth
}

// RegisterWebAccess mounts the account access routes under /api/v1/pam/accounts.
func (h *Handler) RegisterWebAccess(r *route.Router) {
	tags := []string{"PAM Sessions"}

	route.Register(r, route.Route[accessReq, accessRes]{
		Method: http.MethodPost, Path: "/access", OperationID: "pamAccountAccess",
		Description: "Access a PAM account by path and obtain gateway connection details",
		Tags:        tags, RateLimit: route.WriteLimit,
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Validate: func(_ context.Context, req *accessReq) error {
			b := &req.Body
			b.Path = strings.TrimSpace(b.Path)
			if n := utf8.RuneCountInString(b.Path); n < 3 {
				return errutil.Issues(errutil.TooSmall(errutil.SizeString, 3, "", "path"))
			} else if n > 1024 {
				return errutil.Issues(errutil.TooBig(errutil.SizeString, 1024, "", "path"))
			}
			if err := validateReason(b.Reason); err != nil {
				return err
			}
			if err := trimmedMax(b.Duration, "duration", 32); err != nil {
				return err
			}
			return validateHost(b.TargetHost, "targetHost")
		},
		Handler: func(ctx context.Context, req *accessReq) (*accessRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			if !isUserSession(actor) && actor.AuthMode != auth.AuthModeIdentityAccessToken {
				return nil, errutil.BadRequest("Account access requires user or machine identity authentication")
			}
			b := req.Body
			method := models.AccessMethodCLI
			if b.AccessMethod == string(models.AccessMethodWeb) {
				method = models.AccessMethodWeb
			}
			result, err := h.svc.Access(ctx, actor, service.AccessInput{
				Path: b.Path, Reason: b.Reason, Duration: b.Duration, MFASessionID: b.MFASessionID,
				DeviceVerificationID: b.DeviceVerificationID, AccessMethod: method, TargetHost: b.TargetHost,
			})
			if err != nil {
				return nil, err
			}
			h.audit.Record(ctx, actor, &audit.RecordInput{
				ProjectID: result.PamProjectID,
				Event: audit.Event{Type: audit.EventTypePamAccountAccess, Metadata: audit.PamAccountAccessEventMetadata{
					AccountID: result.AccountID.String(), ResourceName: result.AccountName, AccountName: result.AccountName, Reason: b.Reason,
				}},
			})
			res := &accessRes{
				SessionID: result.SessionID.String(), AccountType: result.AccountType, Metadata: result.Metadata,
				SessionDurationMs: result.SessionDuration.Milliseconds(),
			}
			if c := result.Connection; c != nil {
				res.GatewayID, res.RelayHost, res.DirectAddress = c.GatewayID, c.RelayHost, c.DirectAddress
				res.RelayClientCertificate, res.RelayClientPrivateKey, res.RelayServerCertificateChain = c.RelayClientCertificate, c.RelayClientPrivateKey, c.RelayServerCertificateChain
				res.GatewayClientCertificate, res.GatewayClientPrivateKey, res.GatewayServerCertificateChain = c.GatewayClientCertificate, c.GatewayClientPrivateKey, c.GatewayServerCertificateChain
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[ticketReq, ticketRes]{
		Method: http.MethodPost, Path: "/{accountId}/web-access-ticket", OperationID: "pamSessionWebAccessTicket",
		Description: "Create a web access ticket for a PAM account",
		Tags:        tags, RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth),
		Validate: func(_ context.Context, req *ticketReq) error {
			if err := validateReason(req.Body.Reason); err != nil {
				return err
			}
			return validateHost(req.Body.SelectedHost, "selectedHost")
		},
		Handler: func(ctx context.Context, req *ticketReq) (*ticketRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			if !isUserSession(actor) {
				return nil, errutil.BadRequest("Web access requires user authentication")
			}
			b := req.Body
			ticket, err := h.svc.IssueWebAccessTicket(ctx, actor, service.WebAccessTicketInput{
				AccountID: uuid.MustParse(req.AccountID), Reason: b.Reason, MFASessionID: b.MFASessionID,
				DeviceVerificationID: b.DeviceVerificationID, SelectedHost: b.SelectedHost,
			})
			if err != nil {
				return nil, err
			}
			h.audit.Record(ctx, actor, &audit.RecordInput{
				ProjectID: ticket.PamProjectID,
				Event: audit.Event{Type: audit.EventTypePamWebAccessSessionTicketCreated, Metadata: audit.PamWebAccessSessionTicketCreatedEventMetadata{
					AccountID: req.AccountID, ResourceName: ticket.AccountName, AccountName: ticket.AccountName,
				}},
			})
			return &ticketRes{Ticket: ticket.Ticket}, nil
		},
	})

	route.Register(r, route.Route[webAccessReq, webAccessRes]{
		Method: http.MethodGet, Path: "/{accountId}/web-access", OperationID: "pamSessionWebAccess",
		Description: "WebSocket endpoint for web-based access to a PAM account",
		Tags:        tags, RateLimit: route.ReadLimit,
		Handler: func(_ context.Context, req *webAccessReq) (*webAccessRes, error) {
			return &webAccessRes{tickets: h.tickets, accountID: uuid.MustParse(req.AccountID), ticket: *req.Ticket}, nil
		},
	})
}

// webAccessRes answers a plain GET with a hint and upgrades a WebSocket handshake.
type webAccessRes struct {
	Message   string `json:"message"`
	tickets   WebAccessTickets
	accountID uuid.UUID
	ticket    string
}

func (res *webAccessRes) Respond(w http.ResponseWriter, r *http.Request) error {
	if !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		return json.NewEncoder(w).Encode(map[string]string{"message": "WebSocket upgrade required"})
	}
	conn, err := ws.Accept(w, r, ws.Options{})
	if err != nil {
		return nil
	}
	ctx := context.WithoutCancel(r.Context())
	buffer := bufferPreAuthMessages(ctx, conn)
	valid := res.ticketValid(ctx)
	if buffer.overflowed() {
		return nil
	}
	if !valid {
		return conn.Close(closeInvalidTicket, "Invalid or expired ticket")
	}
	// TODO(port): pam-sessions. The per-protocol session handlers (SSH, databases, RDP, data explorer)
	// are not ported, so a valid ticket ends the socket instead of starting a session.
	return conn.Close(closeUnavailable, "Web access is not available yet")
}

func (res *webAccessRes) ticketValid(ctx context.Context) bool {
	userID, code, ok := strings.Cut(res.ticket, ":")
	if !ok {
		return false
	}
	payload, err := res.tickets.Consume(ctx, userID, code)
	if err != nil || payload == nil {
		return false
	}
	var ticket struct {
		AccountID string `json:"accountId"`
	}
	if err := json.Unmarshal(payload, &ticket); err != nil {
		return false
	}
	return ticket.AccountID == res.accountID.String()
}

const (
	preAuthMaxMessages                      = 10
	preAuthMaxBytes                         = 64 * 1024
	closePreAuthFull   websocket.StatusCode = 4008
)

// preAuthBuffer holds what a client sends before its ticket is checked, so a session handler can
// replay it, and closes the socket when the client sends more than the server is willing to hold.
type preAuthBuffer struct {
	mu       sync.Mutex
	messages []preAuthMessage
	bytes    int
	full     bool
}

type preAuthMessage struct {
	kind websocket.MessageType
	data []byte
}

// bufferPreAuthMessages reads the socket until it closes; the reader ends with the connection.
func bufferPreAuthMessages(ctx context.Context, conn *websocket.Conn) *preAuthBuffer {
	b := &preAuthBuffer{}
	go func() {
		for {
			kind, data, err := conn.Read(ctx)
			if err != nil {
				return
			}
			if !b.add(kind, data) {
				_ = conn.Close(closePreAuthFull, "Pre-auth buffer exceeded")
				return
			}
		}
	}()
	return b
}

func (b *preAuthBuffer) add(kind websocket.MessageType, data []byte) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.bytes += len(data)
	if len(b.messages) >= preAuthMaxMessages || b.bytes > preAuthMaxBytes {
		b.full = true
		return false
	}
	b.messages = append(b.messages, preAuthMessage{kind: kind, data: data})
	return true
}

func (b *preAuthBuffer) overflowed() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.full
}
