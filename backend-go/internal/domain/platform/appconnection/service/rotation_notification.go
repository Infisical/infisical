package service

import (
	"context"
	"fmt"
	"log/slog"

	"github.com/infisical/api/internal/platform/mail"
)

func (s *Service) sendRotationFailure(ctx context.Context, failure *RotationFailure) error {
	s.logger.InfoContext(ctx, "Sending credential rotation failure notification", slog.String("connectionId", failure.ConnectionID.String()))
	if err := s.notifyRotationFailure(ctx, failure); err != nil {
		s.logger.ErrorContext(ctx, "Failed to send credential rotation failure notification",
			slog.String("connectionId", failure.ConnectionID.String()), slog.Any("error", err))
		return err
	}
	return nil
}

func (s *Service) notifyRotationFailure(ctx context.Context, failure *RotationFailure) error {
	deps := s.deps.Rotation.Failures
	recipients, err := deps.Recipients.FindRotationFailureRecipients(ctx, failure.OrgID, failure.ProjectID)
	if err != nil {
		return err
	}
	link := fmt.Sprintf("%s/organizations/%s/app-connections", deps.SiteURL, failure.OrgID)
	if failure.ProjectID != "" {
		link = fmt.Sprintf("%s/organizations/%s/projects/secret-management/%s/app-connections", deps.SiteURL, failure.OrgID, failure.ProjectID)
	}
	rotationType := string(failure.Strategy)

	notifications := make([]UserNotification, 0, len(recipients.UserIDs))
	for _, userID := range recipients.UserIDs {
		notifications = append(notifications, UserNotification{
			UserID: userID, OrgID: failure.OrgID, Title: "Credential Rotation Failed", Link: link,
			Body: fmt.Sprintf("Your **%s** credential rotation for connection **%s** failed to rotate.", rotationType, failure.ConnectionName),
		})
	}
	if err := deps.Notifications.NotifyCredentialRotationFailed(ctx, notifications); err != nil {
		return err
	}

	substitutions := map[string]any{
		"connectionName": failure.ConnectionName,
		"rotationType":   rotationType,
		"content": fmt.Sprintf("Your %s credential rotation failed during its scheduled rotation. The last rotation attempt occurred at %s. Please check the rotation status in Infisical for more details.",
			rotationType, failure.AttemptedAt.UTC().Format("2006-01-02T15:04:05.000Z")),
		"rotationUrl": link,
	}
	if recipients.ProjectName != "" {
		substitutions["projectName"] = recipients.ProjectName
	}
	_, err = deps.Mailer.SendMail(ctx, mail.Message{
		Template: mail.TemplateCredentialRotationFailed, SubjectLine: "Credential Rotation Failed",
		Recipients: recipients.Emails, Substitutions: substitutions,
	})
	return err
}
