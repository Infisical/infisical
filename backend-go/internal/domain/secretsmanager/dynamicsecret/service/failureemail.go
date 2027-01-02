package service

import (
	"context"
	"fmt"
	"net/url"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/mail"
	"github.com/infisical/api/internal/platform/queue"
)

// FailureRecipients finds who hears about a lease that could not be revoked.
type FailureRecipients interface {
	// ProjectAdminEmails returns the emails of the project's users with the built-in admin role.
	ProjectAdminEmails(ctx context.Context, projectID string) ([]string, error)
}

// Mailer sends email.
type Mailer interface {
	SendMail(ctx context.Context, message mail.Message) (mail.Result, error)
}

// HandleFailureEmailJob emails the project admins that a lease's revocation retries all failed.
// A lease deleted since the job was queued ends the job without an email.
func (s *Service) HandleFailureEmailJob(ctx context.Context, job *queue.Job) error {
	var p failureEmailPayload
	if err := job.Decode(&p); err != nil {
		return err
	}
	leaseID, err := uuid.Parse(p.LeaseID)
	if err != nil {
		return fmt.Errorf("dynamic secret revocation failure email job: %w", err)
	}
	s.logger.InfoContext(ctx, "Dynamic secret revocation failed. Notifying project admins about failed revocation.", "leaseId", leaseID, "jobId", job.ID)
	lease, err := s.deps.Store.FindLease(ctx, leaseID)
	if err != nil {
		return err
	}
	if lease == nil {
		s.logger.ErrorContext(ctx, "Failed to send dynamic secret lease revocation failed email", "error", "Dynamic secret lease not found")
		return nil
	}
	ds, err := s.deps.Store.FindByID(ctx, lease.DynamicSecretID())
	if err != nil {
		return err
	}
	if ds == nil {
		return nil
	}
	folder, err := s.deps.Folders.FindByID(ctx, ds.FolderID())
	if err != nil {
		return err
	}
	if folder == nil {
		return fmt.Errorf("Failed to find folder with %s", ds.FolderID()) //nolint:staticcheck // the TS message, logged by the queue
	}
	project, err := s.deps.Projects.FindByID(ctx, folder.ProjectID)
	if err != nil {
		return err
	}
	if project == nil {
		return fmt.Errorf("project %s of dynamic secret %s not found", folder.ProjectID, ds.ID())
	}
	recipients, err := s.deps.FailureRecipients.ProjectAdminEmails(ctx, project.ID)
	if err != nil {
		return err
	}
	errorMessage := "An unknown error occurred"
	if details := lease.StatusDetails(); details != nil && *details != "" {
		errorMessage = *details
	}
	leaseURL := fmt.Sprintf("%s/organizations/%s/projects/secret-management/%s/overview?search=%s&secretPath=%s&environments=%s&filterBy=dynamic&dynamicSecretId=%s",
		s.deps.SiteURL, project.OrgID, project.ID, encodeURIComponent(ds.Name()), encodeURIComponent(folder.Path), folder.Environment, ds.ID())
	_, err = s.deps.Mailer.SendMail(ctx, mail.Message{
		Template:    mail.TemplateDynamicSecretLeaseRevocationFailed,
		SubjectLine: "Dynamic Secret Lease Revocation Failed",
		Recipients:  recipients,
		Substitutions: map[string]any{
			"dynamicSecretLeaseUrl": leaseURL,
			"dynamicSecretName":     ds.Name(),
			"projectName":           project.Name,
			"environmentSlug":       folder.Environment,
			"errorMessage":          errorMessage,
		},
	})
	if err != nil {
		s.logger.ErrorContext(ctx, "Failed to send dynamic secret lease revocation failed email", "error", err)
	}
	return err
}

// encodeURIComponent escapes like the JavaScript function of that name, which the frontend's links expect.
func encodeURIComponent(value string) string {
	escaped := strings.ReplaceAll(url.QueryEscape(value), "+", "%20")
	return strings.NewReplacer("%21", "!", "%27", "'", "%28", "(", "%29", ")", "%2A", "*").Replace(escaped)
}
