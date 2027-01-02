package senders

import (
	"bytes"
	"context"
	"errors"
	"html/template"

	"github.com/infisical/api/internal/domain/platform/alerting/service"
	"github.com/infisical/api/internal/platform/errutil"
)

type Mailer interface {
	SendAlertMail(context.Context, []string, string, string) ([]string, error)
}
type NotificationMailer interface {
	SendAlertNotification(context.Context, []string, string, service.Payload) ([]string, error)
}
type emailSender struct {
	mailer        Mailer
	notifications NotificationMailer
}

var emailTemplate = template.Must(template.New("alert").Parse(`<!doctype html><html><body>
<h1>Infisical {{.ResourceKind}} {{.EventLabel}} Alert</h1><p>{{.Summary}}</p>
{{with .Alert.Description}}<p>{{.}}</p>{{end}}
{{with .Alert.Condition}}<p>Condition: {{.}}</p>{{end}}
{{range .Items}}<section><h2>{{if .URL}}<a href="{{.URL}}">{{.Title}}</a>{{else}}{{.Title}}{{end}}</h2>
{{with .Identifier}}<p>{{.}}</p>{{end}}{{with .Summary}}<p>{{.}}</p>{{end}}
{{range .Fields}}<p><strong>{{.Label}}:</strong> {{.Value}}</p>{{end}}</section>{{end}}
{{with .Alert.ViewURL}}<p><a href="{{.}}">View in Infisical</a></p>{{end}}
</body></html>`))

func (emailSender) SecretFields() []string { return nil }
func (emailSender) Parse(c service.Config) (service.Config, error) {
	out := service.Config{}
	if v, exists := c["sendOneEmailToAllRecipients"]; exists {
		if _, ok := v.(bool); !ok {
			return nil, errors.New("expected boolean for sendOneEmailToAllRecipients")
		}
		out["sendOneEmailToAllRecipients"] = v
	}
	return out, nil
}
func (s emailSender) Send(ctx context.Context, in service.SendInput) (service.SendResult, error) {
	if _, err := s.Parse(in.Config); err != nil {
		return service.SendResult{}, err
	}
	if len(in.Recipients) == 0 {
		return service.SendResult{Error: "No recipient for email channel"}, nil
	}
	if s.mailer == nil && s.notifications == nil {
		return service.SendResult{}, errutil.NotImplemented("Alert email delivery is not available")
	}
	p := in.Payload
	addresses := make([]string, 0, len(in.Recipients))
	for _, recipient := range in.Recipients {
		addresses = append(addresses, recipient.Email)
	}
	subject := "Infisical " + p.ResourceKind + " " + p.EventLabel + " Alert"
	var rejected []string
	var err error
	if s.notifications != nil {
		rejected, err = s.notifications.SendAlertNotification(ctx, addresses, subject, p)
	} else {
		if len(p.Items) > 50 {
			p.Items = p.Items[:50]
		}
		var html bytes.Buffer
		if err := emailTemplate.Execute(&html, p); err != nil {
			return service.SendResult{}, err
		}
		rejected, err = s.mailer.SendAlertMail(ctx, addresses, subject, html.String())
	}
	if err != nil {
		return service.SendResult{Error: fallback(err.Error(), "Delivery failed")}, nil
	}
	return service.SendResult{Success: true, RejectedRecipients: rejected}, nil
}
