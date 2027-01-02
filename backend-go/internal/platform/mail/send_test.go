package mail_test

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/mail"
	"github.com/infisical/api/internal/platform/mail/mailtest"
)

func TestSendOrFail_SendsTheMail(t *testing.T) {
	mailer := &mailtest.FakeMailer{}
	if err := mail.SendOrFail(t.Context(), discard, mailer, mfaMessage("ada@example.com"), false); err != nil {
		t.Fatal(err)
	}
	if sent := mailer.Sent(); len(sent) != 1 || sent[0].Template != mail.TemplateEmailMfa {
		t.Fatalf("sent = %v", sent)
	}
}

func TestSendOrFail_Failure(t *testing.T) {
	cases := map[string]struct {
		isCloud bool
		message string
	}{
		"points a self-hosted admin at the SMTP settings": {false, "Failed to send email. This is likely due to a misconfigured SMTP server. Please check your SMTP settings and try again."},
		"hides the SMTP details from a cloud user":        {true, "We could not send you an email. Please try again later."},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			mailer := &mailtest.FakeMailer{FailWith: errors.New("connect ECONNREFUSED 10.0.0.5:587")}
			err := mail.SendOrFail(t.Context(), discard, mailer, mfaMessage("ada@example.com"), tc.isCloud)
			var domainErr *errutil.Error
			if !errors.As(err, &domainErr) {
				t.Fatalf("got %v", err)
			}
			if domainErr.Name != "SmtpError" || domainErr.Status != 500 || domainErr.Message != tc.message {
				t.Fatalf("got %+v", domainErr)
			}
			response := httptest.NewRecorder()
			httpx.NewErrorWriter(discard).Write(response, httptest.NewRequestWithContext(t.Context(), http.MethodPost, "/", http.NoBody), err)
			var body struct {
				StatusCode int    `json:"statusCode"`
				Message    string `json:"message"`
				Error      string `json:"error"`
			}
			if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
				t.Fatal(err)
			}
			if response.Code != 500 || body.StatusCode != 500 || body.Error != "SmtpError" || body.Message != tc.message {
				t.Fatalf("response %d %s", response.Code, response.Body)
			}
			if strings.Contains(response.Body.String(), "ECONNREFUSED") {
				t.Fatalf("response leaks the SMTP failure: %s", response.Body)
			}
			if len(mailer.Sent()) != 0 {
				t.Fatal("a mail was recorded")
			}
		})
	}
}

func TestFakeMailer_RejectedRecipients(t *testing.T) {
	mailer := &mailtest.FakeMailer{RejectedAddresses: []string{"GONE@example.com"}}
	result, err := mailer.SendMail(t.Context(), mfaMessage("ada@example.com", "gone@example.com"))
	if err != nil || len(result.Rejected) != 1 {
		t.Fatalf("got %v, %v", result, err)
	}
	if _, err := mailer.SendMail(t.Context(), mfaMessage("gone@example.com")); !errors.Is(err, mail.ErrAllRecipientsRejected) {
		t.Fatalf("got %v", err)
	}
	if len(mailer.Sent()) != 1 {
		t.Fatalf("%d mails recorded", len(mailer.Sent()))
	}
}
