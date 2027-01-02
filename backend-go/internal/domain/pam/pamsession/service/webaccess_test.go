package service_test

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/pamsession/models"
	"github.com/infisical/api/internal/domain/pam/pamsession/service"
)

type fakeTickets struct{ payloads []string }

func (f *fakeTickets) IssueWebAccessTicket(_ context.Context, _ uuid.UUID, payload string) (string, error) {
	f.payloads = append(f.payloads, payload)
	return "123456", nil
}

func newTicketEnv(t *testing.T) (*accessEnv, *fakeTickets) {
	t.Helper()
	e := newAccessEnv(t)
	tickets := &fakeTickets{}
	e.deps.Tickets = tickets
	return e, tickets
}

func (e *accessEnv) ticket(in service.WebAccessTicketInput) (*service.WebAccessTicket, error) {
	if in.AccountID == uuid.Nil {
		in.AccountID = e.accounts.account.ID
	}
	return e.svc.IssueWebAccessTicket(context.Background(), e.actor, in)
}

func TestIssueWebAccessTicket(t *testing.T) {
	e, tickets := newTicketEnv(t)
	e.accounts.account.TemplatePolicies = map[string]any{"max-session-duration": float64(1800)}

	res, err := e.ticket(service.WebAccessTicketInput{Reason: ptr("  debug  ")})
	if err != nil {
		t.Fatal(err)
	}
	if res.Ticket != e.actor.ActorID.String()+":123456" || res.PamProjectID != projectID || res.AccountName != "db" {
		t.Fatalf("ticket %+v", res)
	}
	var payload map[string]any
	if err := json.Unmarshal([]byte(tickets.payloads[0]), &payload); err != nil {
		t.Fatal(err)
	}
	if payload["accountId"] != e.accounts.account.ID.String() || payload["reason"] != "debug" || payload["maxSessionDurationMs"] != float64(1_800_000) ||
		payload["actorName"] != "Ada Lovelace" || payload["accountType"] != "postgres" || payload["aiAccess"] != "no-model" {
		t.Fatalf("payload %v", payload)
	}
	if e.perm.checked[0] != service.ActionLaunchSessions {
		t.Fatalf("checked %v", e.perm.checked)
	}
}

func TestIssueWebAccessTicketRefusals(t *testing.T) {
	cases := []struct {
		name   string
		setup  func(e *accessEnv)
		in     service.WebAccessTicketInput
		status int
		msg    string
	}{
		{"missing account", func(e *accessEnv) { e.accounts.missing = true }, service.WebAccessTicketInput{}, 404, ""},
		{"account of another project", func(e *accessEnv) { e.accounts.account.ProjectID = "other" }, service.WebAccessTicketInput{}, 404, ""},
		{"unsupported type", func(e *accessEnv) { e.accounts.account.AccountType = "kubernetes" }, service.WebAccessTicketInput{}, 400, "Web access is not supported for this account type"},
		{"windows without recording", func(e *accessEnv) { e.accounts.account.AccountType = "windows" }, service.WebAccessTicketInput{}, 400, "S3 recording must be configured before launching this account"},
		{"clickhouse without http port", func(e *accessEnv) {
			e.accounts.account.AccountType = "clickhouse"
			e.accounts.account.ConnectionDetails = map[string]any{"host": "ch"}
		}, service.WebAccessTicketInput{}, 400, "Web access needs ClickHouse's HTTP interface. Set an HTTP port on this account, or connect with a native client through the CLI."},
		{"reason required", func(e *accessEnv) { e.accounts.account.TemplatePolicies = map[string]any{"require-reason": true} }, service.WebAccessTicketInput{}, 400, "A reason is required to access this account"},
		{"too many web sessions", func(e *accessEnv) {
			web := string(models.AccessMethodWeb)
			for range service.MaxWebSessionsPerUser {
				e.put(func(r *models.Record) {
					r.UserID = &e.actor.ActorID
					r.AccessMethod = &web
					r.ExpiresAt = time.Now().Add(time.Hour)
				})
			}
		}, service.WebAccessTicketInput{}, 400, "You have reached the maximum of 5 active web access sessions. Close an existing session and try again."},
		{"mfa", func(e *accessEnv) { e.accounts.account.TemplatePolicies = map[string]any{"require-mfa": true} }, service.WebAccessTicketInput{}, 501, ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			e, tickets := newTicketEnv(t)
			c.setup(e)
			_, err := e.ticket(c.in)
			assertErr(t, err, c.status, c.msg)
			if len(tickets.payloads) != 0 {
				t.Fatal("a refused request must not issue a ticket")
			}
		})
	}
}

func TestIssueWebAccessTicketChecksPermissionAfterLookup(t *testing.T) {
	e, _ := newTicketEnv(t)
	e.accounts.account.AccountType = "kubernetes"
	_, _ = e.ticket(service.WebAccessTicketInput{})
	if len(e.perm.checked) != 0 {
		t.Fatal("unsupported account types are refused before the permission check")
	}
}
