// Package mailtest provides an in-memory mail.Mailer for tests.
package mailtest

import (
	"context"
	"strings"
	"sync"

	"github.com/infisical/api/internal/platform/mail"
)

// FakeMailer records messages instead of sending them.
type FakeMailer struct {
	mu   sync.Mutex
	sent []mail.Message

	// FailWith, when set, is returned by every SendMail.
	FailWith error
	// Disconnected makes Verify report false.
	Disconnected bool
	// RejectedAddresses are refused the way an SMTP server refuses a recipient, matched without
	// regard to case.
	RejectedAddresses []string
}

var _ mail.Mailer = (*FakeMailer)(nil)

//nolint:gocritic // signature of mail.Mailer
func (f *FakeMailer) SendMail(_ context.Context, message mail.Message) (mail.Result, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.FailWith != nil {
		return mail.Result{}, f.FailWith
	}
	rejected := []string{}
	for _, recipient := range message.Recipients {
		for _, refused := range f.RejectedAddresses {
			if strings.EqualFold(recipient, refused) {
				rejected = append(rejected, recipient)
				break
			}
		}
	}
	if len(message.Recipients) > 0 && len(rejected) == len(message.Recipients) {
		return mail.Result{}, mail.ErrAllRecipientsRejected
	}
	f.sent = append(f.sent, message)
	return mail.Result{Rejected: rejected}, nil
}

func (f *FakeMailer) Verify(context.Context) bool { return !f.Disconnected }

// Sent returns the messages accepted so far.
func (f *FakeMailer) Sent() []mail.Message {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]mail.Message(nil), f.sent...)
}
