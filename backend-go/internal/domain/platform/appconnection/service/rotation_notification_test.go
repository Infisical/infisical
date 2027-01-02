package service_test

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/service"
	"github.com/infisical/api/internal/platform/mail"
	"github.com/infisical/api/internal/platform/queue"
)

type failureRecipients struct {
	found     *service.RotationFailureRecipients
	orgID     uuid.UUID
	projectID string
}

func (r *failureRecipients) FindRotationFailureRecipients(_ context.Context, orgID uuid.UUID, projectID string) (*service.RotationFailureRecipients, error) {
	r.orgID, r.projectID = orgID, projectID
	return r.found, nil
}

type recordingMailer struct {
	sent []mail.Message
	err  error
}

func (m *recordingMailer) SendMail(_ context.Context, message mail.Message) (mail.Result, error) {
	if m.err != nil {
		return mail.Result{}, m.err
	}
	m.sent = append(m.sent, message)
	return mail.Result{}, nil
}

type recordingNotifier struct{ sent []service.UserNotification }

func (n *recordingNotifier) NotifyCredentialRotationFailed(_ context.Context, notifications []service.UserNotification) error {
	n.sent = append(n.sent, notifications...)
	return nil
}

func sendFailureJob(t *testing.T, failures service.RotationFailureDeps, failure service.RotationFailure) error {
	t.Helper()
	svc := service.New(t.Context(), discardLogger(), &service.Deps{Rotation: service.RotationDeps{Failures: failures}})
	payload, err := json.Marshal(failure)
	require.NoError(t, err)
	return svc.HandleRotationScheduleJob(t.Context(), &queue.Job{Name: queue.JobAppConnectionCredentialRotationSendNotification, Payload: payload})
}

func TestRotationFailure_NotifiesProjectAdmins(t *testing.T) {
	orgID, admin := uuid.New(), uuid.New()
	recipients := &failureRecipients{found: &service.RotationFailureRecipients{
		Emails: []string{"admin@example.com"}, UserIDs: []uuid.UUID{admin}, ProjectName: "Payments",
	}}
	mailer, notifier := &recordingMailer{}, &recordingNotifier{}
	attempted := time.Date(2026, 3, 4, 5, 6, 7, 890_000_000, time.UTC)
	err := sendFailureJob(t, service.RotationFailureDeps{Recipients: recipients, Mailer: mailer, Notifications: notifier, SiteURL: "https://app.example.com"},
		service.RotationFailure{ConnectionID: uuid.New(), ConnectionName: "azure-prod", OrgID: orgID, ProjectID: "proj-1",
			Strategy: models.RotationStrategyAzureClientSecret, AttemptedAt: attempted})
	require.NoError(t, err)

	link := "https://app.example.com/organizations/" + orgID.String() + "/projects/secret-management/proj-1/app-connections"
	require.Equal(t, orgID, recipients.orgID)
	require.Equal(t, "proj-1", recipients.projectID)
	require.Equal(t, []service.UserNotification{{
		UserID: admin, OrgID: orgID, Title: "Credential Rotation Failed", Link: link,
		Body: "Your **" + string(models.RotationStrategyAzureClientSecret) + "** credential rotation for connection **azure-prod** failed to rotate.",
	}}, notifier.sent)
	require.Len(t, mailer.sent, 1)
	sent := mailer.sent[0]
	require.Equal(t, mail.TemplateCredentialRotationFailed, sent.Template)
	require.Equal(t, "Credential Rotation Failed", sent.SubjectLine)
	require.Equal(t, []string{"admin@example.com"}, sent.Recipients)
	substitutions := sent.Substitutions.(map[string]any)
	require.Equal(t, "Payments", substitutions["projectName"])
	require.Equal(t, link, substitutions["rotationUrl"])
	require.Contains(t, substitutions["content"], "The last rotation attempt occurred at 2026-03-04T05:06:07.890Z.")
}

func TestRotationFailure_OrgConnectionLinksToOrgAndSurfacesMailFailure(t *testing.T) {
	orgID := uuid.New()
	mailer, notifier := &recordingMailer{err: errors.New("smtp down")}, &recordingNotifier{}
	err := sendFailureJob(t, service.RotationFailureDeps{
		Recipients: &failureRecipients{found: &service.RotationFailureRecipients{Emails: []string{"owner@example.com"}, UserIDs: []uuid.UUID{uuid.New()}}},
		Mailer:     mailer, Notifications: notifier, SiteURL: "https://app.example.com",
	}, service.RotationFailure{ConnectionID: uuid.New(), ConnectionName: "org-conn", OrgID: orgID,
		Strategy: models.RotationStrategyAzureClientSecret, AttemptedAt: time.Now()})
	require.ErrorContains(t, err, "smtp down")
	require.Len(t, notifier.sent, 1)
	require.Equal(t, "https://app.example.com/organizations/"+orgID.String()+"/app-connections", notifier.sent[0].Link)
}
