package mail_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"strings"
	"testing"

	"github.com/infisical/api/internal/platform/mail"
)

var discard = slog.New(slog.NewTextHandler(io.Discard, nil))

func mfaMessage(recipients ...string) mail.Message {
	return mail.Message{
		Template:      mail.TemplateEmailMfa,
		SubjectLine:   "Infisical MFA code",
		Recipients:    recipients,
		Substitutions: map[string]any{"code": "123456"},
	}
}

func newMailer(t *testing.T, cfg *mail.Config) *mail.SMTPMailer {
	t.Helper()
	if cfg.FromAddress == "" {
		cfg.FromName, cfg.FromAddress = "Infisical", "noreply@example.com"
	}
	mailer, err := mail.NewSMTPMailer(discard, cfg)
	if err != nil {
		t.Fatal(err)
	}
	return mailer
}

func TestSendMail_ReturnsTheAddressesTheServerRefused(t *testing.T) {
	server := startSMTPServer(t)
	server.rejectRecipients = []string{"gone@example.com"}
	mailer := newMailer(t, &mail.Config{Host: "127.0.0.1", Port: server.port(), HeloHost: "infisical.example.com"})

	result, err := mailer.SendMail(t.Context(), mfaMessage("ada@example.com", "gone@example.com"))
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Rejected) != 1 || result.Rejected[0] != "gone@example.com" {
		t.Fatalf("rejected = %v", result.Rejected)
	}
	_, recipients, messages, helo := server.snapshot()
	if len(recipients) != 1 || recipients[0] != "ada@example.com" {
		t.Fatalf("recipients = %v", recipients)
	}
	if len(helo) == 0 || helo[0] != "infisical.example.com" {
		t.Fatalf("EHLO names = %v", helo)
	}
	if len(messages) != 1 {
		t.Fatalf("%d messages", len(messages))
	}
	// Quoted-printable breaks long lines with "=\r\n".
	message := strings.ReplaceAll(messages[0], "=\r\n", "")
	for _, want := range []string{
		"From: \"Infisical\" <noreply@example.com>\r\n",
		"To: ada@example.com, gone@example.com\r\n",
		"Subject: Infisical MFA code\r\n",
		"Content-Type: text/html; charset=utf-8\r\n",
		"123456",
	} {
		if !strings.Contains(message, want) {
			t.Errorf("message lacks %q", want)
		}
	}
}

func TestSendMail_AllRecipientsRefused(t *testing.T) {
	server := startSMTPServer(t)
	server.rejectRecipients = []string{"gone@example.com"}
	mailer := newMailer(t, &mail.Config{Host: "127.0.0.1", Port: server.port()})

	_, err := mailer.SendMail(t.Context(), mfaMessage("gone@example.com"))
	if !errors.Is(err, mail.ErrAllRecipientsRejected) {
		t.Fatalf("got %v", err)
	}
	if _, _, messages, _ := server.snapshot(); len(messages) != 0 {
		t.Fatal("a message was sent")
	}
}

func TestSendMail_SMTPNotConfigured(t *testing.T) {
	mailer := newMailer(t, &mail.Config{})
	result, err := mailer.SendMail(t.Context(), mfaMessage("ada@example.com"))
	if err != nil {
		t.Fatal(err)
	}
	if result.Rejected == nil || len(result.Rejected) != 0 {
		t.Fatalf("rejected = %#v", result.Rejected)
	}
}

func TestSendMail_UnknownTemplate(t *testing.T) {
	mailer := newMailer(t, &mail.Config{})
	_, err := mailer.SendMail(t.Context(), mail.Message{Template: "missing"})
	if err == nil || err.Error() != "Email template missing not found" {
		t.Fatalf("got %v", err)
	}
}

func TestSendMail_Attachments(t *testing.T) {
	server := startSMTPServer(t)
	mailer := newMailer(t, &mail.Config{Host: "127.0.0.1", Port: server.port()})
	message := mfaMessage("ada@example.com")
	message.Attachments = []mail.Attachment{{Filename: "report.csv", Content: []byte("a,b\n1,2\n"), ContentType: "text/csv"}}

	if _, err := mailer.SendMail(t.Context(), message); err != nil {
		t.Fatal(err)
	}
	_, _, messages, _ := server.snapshot()
	for _, want := range []string{"multipart/mixed", "text/csv; name=report.csv", "attachment; filename=report.csv", "YSxiCjEsMgo="} {
		if !strings.Contains(messages[0], want) {
			t.Errorf("message lacks %q", want)
		}
	}
}

func TestSendMail_PasswordLogin(t *testing.T) {
	server := startSMTPServer(t)
	mailer := newMailer(t, &mail.Config{Host: "127.0.0.1", Port: server.port(), Username: "user", Password: "pass"})
	if _, err := mailer.SendMail(t.Context(), mfaMessage("ada@example.com")); err != nil {
		t.Fatal(err)
	}
	auth, _, _, _ := server.snapshot()
	if len(auth) != 1 || auth[0] != "PLAIN \x00user\x00pass" {
		t.Fatalf("auth = %q", auth)
	}
}

func TestSendMail_UsernameWithoutPasswordSkipsLogin(t *testing.T) {
	server := startSMTPServer(t)
	mailer := newMailer(t, &mail.Config{Host: "127.0.0.1", Port: server.port(), Username: "user"})
	if _, err := mailer.SendMail(t.Context(), mfaMessage("ada@example.com")); err != nil {
		t.Fatal(err)
	}
	if auth, _, _, _ := server.snapshot(); len(auth) != 0 {
		t.Fatalf("auth = %q", auth)
	}
}

func TestSendMail_RequireTLSWithoutSTARTTLS(t *testing.T) {
	server := startSMTPServer(t)
	mailer := newMailer(t, &mail.Config{Host: "127.0.0.1", Port: server.port(), RequireTLS: true})
	if _, err := mailer.SendMail(t.Context(), mfaMessage("ada@example.com")); err == nil {
		t.Fatal("sent without TLS")
	}
	if _, _, messages, _ := server.snapshot(); len(messages) != 0 {
		t.Fatal("a message was sent")
	}
}

func TestVerify(t *testing.T) {
	server := startSMTPServer(t)
	if !newMailer(t, &mail.Config{Host: "127.0.0.1", Port: server.port()}).Verify(t.Context()) {
		t.Fatal("a reachable server did not verify")
	}
	port := server.port()
	_ = server.listener.Close()
	if newMailer(t, &mail.Config{Host: "127.0.0.1", Port: port}).Verify(t.Context()) {
		t.Fatal("an unreachable server verified")
	}
}

func TestVerify_RequireTLSWithoutSTARTTLS(t *testing.T) {
	server := startSMTPServer(t)
	if newMailer(t, &mail.Config{Host: "127.0.0.1", Port: server.port(), RequireTLS: true}).Verify(t.Context()) {
		t.Fatal("verified without TLS")
	}
}

// tokenSource hands out at-1, at-2, ... and counts the fetches.
type tokenSource struct {
	tokens []string
	calls  []bool
	err    error
}

func (s *tokenSource) AccessToken(_ context.Context, renew bool) (string, error) {
	s.calls = append(s.calls, renew)
	if s.err != nil {
		return "", s.err
	}
	if renew {
		s.tokens = s.tokens[1:]
	}
	return s.tokens[0], nil
}

func TestXOAUTH2_RenewsOnceWhenTheServerRejectsTheToken(t *testing.T) {
	server := startSMTPServer(t)
	server.acceptTokens = []string{"at-2"}
	source := &tokenSource{tokens: []string{"at-1", "at-2"}}
	mailer := newMailer(t, &mail.Config{Host: "127.0.0.1", Port: server.port(), Username: "mailer@example.com", OAuth: source})

	if !mailer.Verify(t.Context()) {
		t.Fatal("verify failed")
	}
	auth, _, _, _ := server.snapshot()
	want := []string{
		"XOAUTH2 user=mailer@example.com\x01auth=Bearer at-1\x01\x01",
		"XOAUTH2 user=mailer@example.com\x01auth=Bearer at-2\x01\x01",
	}
	if strings.Join(auth, "|") != strings.Join(want, "|") {
		t.Fatalf("auth = %q", auth)
	}
	if len(source.calls) != 2 || source.calls[0] || !source.calls[1] {
		t.Fatalf("token requests = %v", source.calls)
	}
}

func TestXOAUTH2_FailsWithTheTokenEndpointError(t *testing.T) {
	server := startSMTPServer(t)
	source := &tokenSource{err: errors.New("SMTP OAuth token request to idp.example.com failed with status 400: invalid_grant")}
	mailer := newMailer(t, &mail.Config{Host: "127.0.0.1", Port: server.port(), Username: "mailer@example.com", OAuth: source})

	_, err := mailer.SendMail(t.Context(), mfaMessage("ada@example.com"))
	if !errors.Is(err, source.err) {
		t.Fatalf("got %v", err)
	}
	if auth, _, _, _ := server.snapshot(); len(auth) != 0 {
		t.Fatalf("auth = %q", auth)
	}
}
