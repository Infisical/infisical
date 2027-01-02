// Package service holds the use cases of secrets audit reports: request a batch for a project or
// the organization, list, read and delete them. Generation itself runs in the audit report queue.
//
// Spec: backend/src/ee/services/audit-report/audit-report-service.ts.
package service

import (
	"context"
	"log/slog"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/auditreport/models"
	"github.com/infisical/api/internal/domain/secretsmanager/auditreport/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Insights permission actions, the same on the project insights subject and the org
// secrets-management-insights subject.
const (
	ActionRead           = "read"
	ActionGenerateReport = "generate-report"
	ActionDeleteReport   = "delete-report"
)

// Checker is one actor's insights permission in one scope.
type Checker interface {
	Can(action string) bool
	Assert(action string) error
}

type Permissions interface {
	Project(ctx context.Context, actor *auth.Identity, projectID string) (Checker, error)
	Org(ctx context.Context, actor *auth.Identity) (Checker, error)
}

type Plans interface {
	HasInsights(ctx context.Context, orgID uuid.UUID) bool
}

type Projects interface {
	// UsesSecretV2Bridge reports whether the project exists and stores secrets in the v2 model.
	UsesSecretV2Bridge(ctx context.Context, projectID string) (found, bridged bool, err error)
}

type Users interface {
	Email(ctx context.Context, userID uuid.UUID) (*string, error)
	// OrgMemberIDsByUsername maps the lowercased username and email of each org member whose
	// username is in usernames to their user ID.
	OrgMemberIDsByUsername(ctx context.Context, orgID uuid.UUID, usernames []string) (map[string]uuid.UUID, error)
}

type Queue interface {
	EnqueueGeneration(ctx context.Context, reportID string) error
}

type Stores struct{ Reports store.Store }

type Deps struct {
	Store       store.Store
	Tx          pgtx.Runner[Stores]
	Permissions Permissions
	Plans       Plans
	Projects    Projects
	Users       Users
	Queue       Queue
	// ClickHouseAuditLogs is true when audit logs are stored in ClickHouse.
	ClickHouseAuditLogs bool
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger, deps: deps}
}

func (s *Service) assertPlan(ctx context.Context, actor *auth.Identity) error {
	if !s.deps.Plans.HasInsights(ctx, actor.OrgID) {
		return errutil.BadRequest("Audit reports are not available on your plan. Please upgrade to access audit reports.")
	}
	return nil
}

func notFound(id string) error { return errutil.NotFound("Audit report with ID '%s' not found", id) }

// recipientCan reports whether a recipient, checked as themselves, may read insights.
type recipientCan func(ctx context.Context, recipient *auth.Identity) bool

func (s *Service) resolveRecipients(ctx context.Context, requested []string, actor *auth.Identity, can recipientCan) ([]string, error) {
	as := func(userID uuid.UUID) *auth.Identity {
		return &auth.Identity{AuthMode: actor.AuthMode, Actor: auth.ActorTypeUser, ActorID: userID, OrgID: actor.OrgID,
			RootOrgID: actor.RootOrgID, ParentOrgID: actor.ParentOrgID, OrgName: actor.OrgName}
	}
	if len(requested) > 0 {
		if len(requested) > models.MaxEmailRecipients {
			return nil, errutil.BadRequest("A maximum of %d recipients is allowed", models.MaxEmailRecipients)
		}
		emails := models.NormalizeRecipients(requested)
		members, err := s.deps.Users.OrgMemberIDsByUsername(ctx, actor.OrgID, emails)
		if err != nil {
			return nil, err
		}
		var rejected []string
		for _, email := range emails {
			userID, ok := members[email]
			if !ok || !can(ctx, as(userID)) {
				rejected = append(rejected, "'"+email+"'")
			}
		}
		if len(rejected) > 0 {
			return nil, errutil.BadRequest("The following recipients cannot receive this report because they are not members of your organization with access to insights: %s. Remove them from the recipient list, or grant them insights access, and try again.", strings.Join(rejected, ", "))
		}
		return emails, nil
	}
	if !can(ctx, as(actor.ActorID)) {
		return nil, errutil.Forbidden("You do not have permission to view insights, so this report cannot be sent to you. Add recipients who can view insights, or ask an administrator for insights access.")
	}
	email, err := s.deps.Users.Email(ctx, actor.ActorID)
	if err != nil {
		return nil, err
	}
	if email == nil || *email == "" {
		return nil, errutil.BadRequest("At least one email recipient is required")
	}
	return []string{*email}, nil
}

func (s *Service) canRead(scope func(ctx context.Context, actor *auth.Identity) (Checker, error)) recipientCan {
	return func(ctx context.Context, recipient *auth.Identity) bool {
		checker, err := scope(ctx, recipient)
		if err != nil {
			s.logger.DebugContext(ctx, "audit report recipient cannot read insights", "userId", recipient.ActorID, "error", err)
			return false
		}
		return checker.Can(ActionRead)
	}
}

// RequestProjectReport queues a batch of reports for a project.
func (s *Service) RequestProjectReport(ctx context.Context, actor *auth.Identity, projectID string, configs []models.Config, recipients []string) (*models.Report, error) {
	if err := s.assertPlan(ctx, actor); err != nil {
		return nil, err
	}
	checker, err := s.deps.Permissions.Project(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	if err := checker.Assert(ActionGenerateReport); err != nil {
		return nil, err
	}
	found, bridged, err := s.deps.Projects.UsesSecretV2Bridge(ctx, projectID)
	if err != nil {
		return nil, err
	}
	if !found {
		return nil, errutil.NotFound("Project with ID '%s' not found", projectID)
	}
	if !bridged {
		return nil, errutil.BadRequest("Audit reports are not supported for this project version")
	}
	if err := models.CheckBatch(configs); err != nil {
		return nil, errutil.BadRequest("%s", err.Error())
	}
	emails, err := s.resolveRecipients(ctx, recipients, actor, s.canRead(func(ctx context.Context, a *auth.Identity) (Checker, error) {
		return s.deps.Permissions.Project(ctx, a, projectID)
	}))
	if err != nil {
		return nil, err
	}
	var created *models.Report
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if err := st.Reports.LockProjectRequests(ctx, projectID); err != nil {
			return err
		}
		inFlight, err := st.Reports.CountInFlightByProject(ctx, projectID)
		if err != nil {
			return err
		}
		if inFlight >= models.MaxInFlight {
			return errutil.BadRequest("This project already has %d reports in progress. Please wait for them to finish.", models.MaxInFlight)
		}
		created, err = st.Reports.Create(ctx, models.NewProjectReport(projectID, actor.ActorID.String(), configs, emails))
		return err
	})
	if err != nil {
		return nil, err
	}
	if err := s.deps.Queue.EnqueueGeneration(ctx, created.ID); err != nil {
		return nil, err
	}
	s.logger.InfoContext(ctx, "audit report requested", "auditReportId", created.ID, "projectId", projectID)
	return created, nil
}

// RequestOrgReport queues a batch of reports for the actor's organization.
func (s *Service) RequestOrgReport(ctx context.Context, actor *auth.Identity, configs []models.Config, recipients []string) (*models.Report, error) {
	if err := s.assertPlan(ctx, actor); err != nil {
		return nil, err
	}
	checker, err := s.deps.Permissions.Org(ctx, actor)
	if err != nil {
		return nil, err
	}
	if err := checker.Assert(ActionGenerateReport); err != nil {
		return nil, err
	}
	if err := models.CheckBatch(configs); err != nil {
		return nil, errutil.BadRequest("%s", err.Error())
	}
	if labels := models.RequiringClickHouse(configs); labels != "" && !s.deps.ClickHouseAuditLogs {
		return nil, errutil.BadRequest("The following reports require audit logs to be stored in ClickHouse, which is not enabled on this instance: %s", labels)
	}
	emails, err := s.resolveRecipients(ctx, recipients, actor, s.canRead(s.deps.Permissions.Org))
	if err != nil {
		return nil, err
	}
	orgID := actor.OrgID.String()
	var created *models.Report
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if err := st.Reports.LockOrgRequests(ctx, orgID); err != nil {
			return err
		}
		inFlight, err := st.Reports.CountInFlightByOrg(ctx, orgID)
		if err != nil {
			return err
		}
		if inFlight >= models.MaxInFlight {
			return errutil.BadRequest("This organization already has %d reports in progress. Please wait for them to finish.", models.MaxInFlight)
		}
		created, err = st.Reports.Create(ctx, models.NewOrgReport(orgID, actor.ActorID.String(), configs, emails))
		return err
	})
	if err != nil {
		return nil, err
	}
	if err := s.deps.Queue.EnqueueGeneration(ctx, created.ID); err != nil {
		return nil, err
	}
	s.logger.InfoContext(ctx, "org audit report requested", "auditReportId", created.ID, "orgId", orgID)
	return created, nil
}

// List is one page of reports and the scope's total.
type List struct {
	Reports    []models.Report
	TotalCount int
}

func (s *Service) ListProjectReports(ctx context.Context, actor *auth.Identity, projectID string, page store.Page) (*List, error) {
	if err := s.assertPlan(ctx, actor); err != nil {
		return nil, err
	}
	checker, err := s.deps.Permissions.Project(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	if err := checker.Assert(ActionRead); err != nil {
		return nil, err
	}
	reports, err := s.deps.Store.ListByProject(ctx, projectID, page)
	if err != nil {
		return nil, err
	}
	total, err := s.deps.Store.CountByProject(ctx, projectID)
	if err != nil {
		return nil, err
	}
	return &List{Reports: reports, TotalCount: total}, nil
}

func (s *Service) GetProjectReport(ctx context.Context, actor *auth.Identity, projectID, id string) (*models.Report, error) {
	if err := s.assertPlan(ctx, actor); err != nil {
		return nil, err
	}
	report, err := s.deps.Store.FindByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if report == nil || !report.InProject(projectID) {
		return nil, notFound(id)
	}
	checker, err := s.deps.Permissions.Project(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	if err := checker.Assert(ActionRead); err != nil {
		return nil, err
	}
	return report, nil
}

// DeleteProjectReport presents a report the actor may not delete as not found.
func (s *Service) DeleteProjectReport(ctx context.Context, actor *auth.Identity, projectID, id string) (*models.Report, error) {
	report, err := s.deps.Store.FindByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if report == nil || !report.InProject(projectID) {
		return nil, notFound(id)
	}
	checker, err := s.deps.Permissions.Project(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	if !checker.Can(ActionDeleteReport) {
		return nil, notFound(id)
	}
	if err := s.deps.Store.Delete(ctx, report.ID); err != nil {
		return nil, err
	}
	return report, nil
}

func (s *Service) ListOrgReports(ctx context.Context, actor *auth.Identity, page store.Page) (*List, error) {
	if err := s.assertPlan(ctx, actor); err != nil {
		return nil, err
	}
	checker, err := s.deps.Permissions.Org(ctx, actor)
	if err != nil {
		return nil, err
	}
	if err := checker.Assert(ActionRead); err != nil {
		return nil, err
	}
	orgID := actor.OrgID.String()
	reports, err := s.deps.Store.ListByOrg(ctx, orgID, page)
	if err != nil {
		return nil, err
	}
	total, err := s.deps.Store.CountByOrg(ctx, orgID)
	if err != nil {
		return nil, err
	}
	return &List{Reports: reports, TotalCount: total}, nil
}

// DeleteOrgReport presents another scope's report, or one the actor may not delete, as not found.
func (s *Service) DeleteOrgReport(ctx context.Context, actor *auth.Identity, id string) (*models.Report, error) {
	report, err := s.deps.Store.FindByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if report == nil || !report.InOrg(actor.OrgID.String()) {
		return nil, notFound(id)
	}
	checker, err := s.deps.Permissions.Org(ctx, actor)
	if err != nil {
		return nil, err
	}
	if !checker.Can(ActionDeleteReport) {
		return nil, notFound(id)
	}
	if err := s.deps.Store.Delete(ctx, report.ID); err != nil {
		return nil, err
	}
	return report, nil
}
