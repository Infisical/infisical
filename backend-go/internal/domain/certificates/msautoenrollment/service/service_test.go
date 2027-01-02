package service_test

import (
	"context"
	"io"
	"log/slog"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/msautoenrollment/service"
)

type enrollments struct{ enabled bool }

func (e enrollments) Enabled(context.Context, uuid.UUID, uuid.UUID) (bool, error) {
	return e.enabled, nil
}

func TestNotEnabledIsASoapFault(t *testing.T) {
	svc := service.New(context.Background(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{Enrollments: enrollments{}})
	res, err := svc.Policies(context.Background(), service.Request{ApplicationID: uuid.New(), ProfileID: uuid.New()})
	want := `<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" xmlns:a="http://www.w3.org/2005/08/addressing"><s:Header><a:Action s:mustUnderstand="1">http://www.w3.org/2005/08/addressing/soap/fault</a:Action></s:Header><s:Body><s:Fault><s:Code><s:Value>s:Receiver</s:Value></s:Code><s:Reason><s:Text xml:lang="en-US">Microsoft Autoenrollment is not turned on for this profile in the application.</s:Text></s:Reason></s:Fault></s:Body></s:Envelope>`
	if err != nil || res == nil || res.StatusCode != 404 || res.Body != want {
		t.Fatalf("res=%+v err=%v", res, err)
	}
}
