package mail_test

import (
	"testing"

	"github.com/infisical/api/internal/platform/mail"
)

func assertOneEncryptedMessage(t *testing.T, server *smtpServer) {
	t.Helper()
	encrypted := server.encryptedMessages()
	if len(encrypted) != 1 || !encrypted[0] {
		t.Fatalf("messages received over TLS = %v, want one encrypted message", encrypted)
	}
}

func assertNothingSent(t *testing.T, server *smtpServer) {
	t.Helper()
	if _, recipients, messages, _ := server.snapshot(); len(messages) != 0 || len(recipients) != 0 {
		t.Fatalf("recipients = %v, %d messages; want nothing sent", recipients, len(messages))
	}
}

func TestSendMail_STARTTLSWithCustomCA(t *testing.T) {
	server, certPEM := startTLSSMTPServer(t, false)
	mailer := newMailer(t, &mail.Config{
		Host: "127.0.0.1", Port: server.port(), RequireTLS: true, TLSRejectUnauthorized: true, CustomCACert: certPEM,
		Username: "user", Password: "pass",
	})
	if _, err := mailer.SendMail(t.Context(), mfaMessage("ada@example.com")); err != nil {
		t.Fatal(err)
	}
	assertOneEncryptedMessage(t, server)
	if auth, _, _, _ := server.snapshot(); len(auth) != 1 {
		t.Fatalf("auth commands = %v, want the login after STARTTLS", auth)
	}
}

func TestSendMail_STARTTLSUntrustedCertificate(t *testing.T) {
	server, _ := startTLSSMTPServer(t, false)
	mailer := newMailer(t, &mail.Config{Host: "127.0.0.1", Port: server.port(), TLSRejectUnauthorized: true})
	if _, err := mailer.SendMail(t.Context(), mfaMessage("ada@example.com")); err == nil {
		t.Fatal("sent to a server whose certificate is not trusted")
	}
	assertNothingSent(t, server)
}

func TestSendMail_STARTTLSRejectUnauthorizedOff(t *testing.T) {
	server, _ := startTLSSMTPServer(t, false)
	mailer := newMailer(t, &mail.Config{Host: "127.0.0.1", Port: server.port(), TLSRejectUnauthorized: false})
	if _, err := mailer.SendMail(t.Context(), mfaMessage("ada@example.com")); err != nil {
		t.Fatal(err)
	}
	assertOneEncryptedMessage(t, server)
}

func TestSendMail_IgnoreTLSSkipsSTARTTLS(t *testing.T) {
	server, _ := startTLSSMTPServer(t, false)
	mailer := newMailer(t, &mail.Config{Host: "127.0.0.1", Port: server.port(), IgnoreTLS: true, TLSRejectUnauthorized: true})
	if _, err := mailer.SendMail(t.Context(), mfaMessage("ada@example.com")); err != nil {
		t.Fatal(err)
	}
	if encrypted := server.encryptedMessages(); len(encrypted) != 1 || encrypted[0] {
		t.Fatalf("messages received over TLS = %v, want one plaintext message", encrypted)
	}
}

func TestSendMail_ImplicitTLS(t *testing.T) {
	server, certPEM := startTLSSMTPServer(t, true)
	mail.UseImplicitTLSPort(t, server.port())
	mailer := newMailer(t, &mail.Config{
		Host: "127.0.0.1", Port: server.port(), TLSRejectUnauthorized: true, CustomCACert: certPEM,
		// Implicit TLS is used even when STARTTLS is turned off.
		IgnoreTLS: true,
	})
	if _, err := mailer.SendMail(t.Context(), mfaMessage("ada@example.com")); err != nil {
		t.Fatal(err)
	}
	assertOneEncryptedMessage(t, server)
}

func TestSendMail_ImplicitTLSUntrustedCertificate(t *testing.T) {
	server, _ := startTLSSMTPServer(t, true)
	mail.UseImplicitTLSPort(t, server.port())
	mailer := newMailer(t, &mail.Config{Host: "127.0.0.1", Port: server.port(), TLSRejectUnauthorized: true})
	if _, err := mailer.SendMail(t.Context(), mfaMessage("ada@example.com")); err == nil {
		t.Fatal("sent to a server whose certificate is not trusted")
	}
	assertNothingSent(t, server)
}

func TestNewSMTPMailer_CustomCAWithoutCertificate(t *testing.T) {
	if _, err := mail.NewSMTPMailer(discard, &mail.Config{CustomCACert: "not a certificate"}); err == nil {
		t.Fatal("accepted a custom CA with no PEM certificate")
	}
}

func TestDefaultHeloName(t *testing.T) {
	tests := map[string]string{
		"mail.example.com": "mail.example.com",
		"3f9a2c1d7b6e":     "[127.0.0.1]",
		"":                 "[127.0.0.1]",
		"10.0.0.5":         "[10.0.0.5]",
	}
	for hostname, want := range tests {
		if got := mail.DefaultHeloName(hostname); got != want {
			t.Errorf("defaultHeloName(%q) = %q, want %q", hostname, got, want)
		}
	}
}
