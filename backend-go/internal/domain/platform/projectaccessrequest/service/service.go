// Package service lets a user ask a project's admins for access and see which of their requests are open.
package service

import (
	"context"
	"fmt"
	"log/slog"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	notificationmodels "github.com/infisical/api/internal/domain/platform/inappnotifications/models"
	notificationservice "github.com/infisical/api/internal/domain/platform/inappnotifications/service"
	"github.com/infisical/api/internal/domain/platform/projectaccessrequest/models"
	"github.com/infisical/api/internal/domain/platform/projectaccessrequest/store"
	projectmodels "github.com/infisical/api/internal/domain/platform/projects/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/mail"
)

type Projects interface {
	// FindIncludingDeleted returns nil for an unknown project.
	FindIncludingDeleted(ctx context.Context, projectID string) (*projectmodels.Project, error)
}

type OrgPermission interface {
	// AssertRequestAccess checks the org permission "request-access" on "project".
	AssertRequestAccess(ctx context.Context, actor *auth.Identity, orgID uuid.UUID) error
}

type ProjectAccess interface {
	HasProjectAccess(ctx context.Context, actor *auth.Identity, projectID string) bool
}

type MemberRole struct {
	Role           string
	CustomRoleSlug string
}

// Member is a user with a membership in the project.
type Member struct {
	UserID uuid.UUID
	Email  string
	Roles  []MemberRole
}

func (m Member) isAdmin() bool {
	return slices.ContainsFunc(m.Roles, func(r MemberRole) bool { return r.Role == "admin" })
}

type Members interface {
	// ListUserMembers lists the non-ghost user members of the project, ordered by username.
	ListUserMembers(ctx context.Context, projectID string) ([]Member, error)
	// CustomRolesThatCanAddMembers lists the slugs of the project's custom roles allowed "create" on "member".
	CustomRolesThatCanAddMembers(ctx context.Context, projectID string) ([]string, error)
}

type User struct {
	Email     *string
	Username  string
	FirstName *string
	LastName  *string
}

type Directory interface {
	FindUser(ctx context.Context, userID uuid.UUID) (*User, error)
	OrgName(ctx context.Context, orgID uuid.UUID) (string, error)
}

type Notifications interface {
	CreateUserNotifications(ctx context.Context, notifications []notificationservice.CreateInput) error
}

type Mailer interface {
	SendMail(ctx context.Context, message mail.Message) (mail.Result, error)
}

type Deps struct {
	Store         store.Store
	Projects      Projects
	OrgPermission OrgPermission
	ProjectAccess ProjectAccess
	Members       Members
	Directory     Directory
	Notifications Notifications
	Mailer        Mailer
	SiteURL       string
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger.With(slog.String("service", "project-access-request")), deps: deps}
}

// ListMyPending lists the actor's open requests in the actor's org; only users make requests.
func (s *Service) ListMyPending(ctx context.Context, actor *auth.Identity) ([]models.Pending, error) {
	if actor.Actor != auth.ActorTypeUser {
		return []models.Pending{}, nil
	}
	return s.deps.Store.ListPendingInOrg(ctx, actor.ActorID, actor.OrgID)
}

var (
	urlSlugs      = map[projectmodels.Type]string{projectmodels.TypeSecretManager: "secret-management"}
	orgScopedPath = map[projectmodels.Type]string{projectmodels.TypeCertificateManager: "cert-manager", projectmodels.TypePAM: "pam"}
	productLabels = map[projectmodels.Type]string{
		projectmodels.TypeCertificateManager: "Certificate Manager",
		projectmodels.TypeSecretScanning:     "Secret Scanning",
		projectmodels.TypePAM:                "Privileged Access Manager",
	}
)

// RequestAccess records the request, notifies the project admins in-app and emails whoever can grant
// access. It returns the requester.
func (s *Service) RequestAccess(ctx context.Context, actor *auth.Identity, projectID, comment string) (*User, error) {
	project, err := s.deps.Projects.FindIncludingDeleted(ctx, projectID)
	if err != nil {
		return nil, err
	}
	if project == nil {
		return nil, errutil.NotFound("Project with ID %s not found", projectID)
	}
	if err := s.deps.OrgPermission.AssertRequestAccess(ctx, actor, project.OrgID()); err != nil {
		return nil, err
	}
	if s.deps.ProjectAccess.HasProjectAccess(ctx, actor, projectID) {
		return nil, errutil.BadRequest("User already has access to the project")
	}
	request, err := models.NewPending(models.NewInput{
		ProjectID: projectID, ProjectType: project.Type(), RequesterUserID: actor.ActorID, Comment: comment,
	}, time.Now())
	if err != nil {
		return nil, err
	}

	members, err := s.deps.Members.ListUserMembers(ctx, projectID)
	if err != nil {
		return nil, err
	}
	var admins []Member
	for _, m := range members {
		if m.isAdmin() {
			admins = append(admins, m)
		}
	}
	recipients, err := s.grantors(ctx, projectID, admins, members)
	if err != nil {
		return nil, err
	}
	if len(recipients) == 0 {
		return nil, errutil.BadRequest("No users in this project have permission to grant you access. Please contact an organization administrator to assign the necessary permissions.")
	}

	orgName, err := s.deps.Directory.OrgName(ctx, actor.OrgID)
	if err != nil {
		return nil, err
	}
	requester, err := s.deps.Directory.FindUser(ctx, actor.ActorID)
	if err != nil {
		return nil, err
	}
	if requester == nil {
		return nil, errutil.NotFound("User with ID '%s' not found", actor.ActorID)
	}

	callbackPath := fmt.Sprintf("/organizations/%s/projects/%s/%s/access-management?selectedTab=members&requesterEmail=%s",
		project.OrgID(), urlSlug(project.Type()), project.ID(), encodeURIComponent(deref(requester.Email)))
	if path, ok := orgScopedPath[project.Type()]; ok {
		callbackPath = fmt.Sprintf("/organizations/%s/%s/access-management?selectedTab=members&requesterEmail=%s",
			project.OrgID(), path, encodeURIComponent(deref(requester.Email)))
	}
	name := jsText(requester.FirstName) + " " + jsText(requester.LastName)
	title := "Project Access Request"
	body := fmt.Sprintf("**%s** (%s) has requested access to the project **%s**.", name, jsText(requester.Email), project.Name())
	label, hasLabel := productLabels[project.Type()]
	if hasLabel {
		title = label + " Access Request"
		body = fmt.Sprintf("**%s** (%s) has requested access to **%s**.", name, jsText(requester.Email), label)
	}

	if _, err := s.deps.Store.UpsertPending(ctx, request); err != nil {
		return nil, err
	}
	notifications := make([]notificationservice.CreateInput, 0, len(admins))
	for _, m := range admins {
		notifications = append(notifications, notificationservice.CreateInput{
			UserID: m.UserID.String(), OrgID: project.OrgID().String(), Type: notificationmodels.TypeProjectAccessRequest,
			Title: title, Body: body, Link: callbackPath,
		})
	}
	if err := s.deps.Notifications.CreateUserNotifications(ctx, notifications); err != nil {
		return nil, err
	}
	substitutions := map[string]any{
		"requesterName": name, "requesterEmail": requester.Email, "projectName": project.Name(),
		"orgName": orgName, "note": request.Record().Comment, "callback_url": s.deps.SiteURL + callbackPath,
	}
	if hasLabel {
		substitutions["productLabel"] = label
	}
	if _, err := s.deps.Mailer.SendMail(ctx, mail.Message{
		Template: mail.TemplateProjectAccessRequest, SubjectLine: title, Recipients: recipients, Substitutions: substitutions,
	}); err != nil {
		return nil, err
	}
	return requester, nil
}

// grantors are the admins' emails, or, in a project without admins, the emails of members whose
// custom role can add members.
func (s *Service) grantors(ctx context.Context, projectID string, admins, members []Member) ([]string, error) {
	if len(admins) > 0 {
		return emails(admins), nil
	}
	slugs, err := s.deps.Members.CustomRolesThatCanAddMembers(ctx, projectID)
	if err != nil || len(slugs) == 0 {
		return nil, err
	}
	var holders []Member
	for _, m := range members {
		if slices.ContainsFunc(m.Roles, func(r MemberRole) bool { return r.CustomRoleSlug != "" && slices.Contains(slugs, r.CustomRoleSlug) }) {
			holders = append(holders, m)
		}
	}
	return emails(holders), nil
}

func emails(members []Member) []string {
	var out []string
	for _, m := range members {
		if m.Email != "" {
			out = append(out, m.Email)
		}
	}
	return out
}

func urlSlug(t projectmodels.Type) string {
	if slug, ok := urlSlugs[t]; ok {
		return slug
	}
	return string(t)
}

func encodeURIComponent(s string) string {
	return strings.ReplaceAll(url.QueryEscape(s), "+", "%20")
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

// jsText renders a nullable name the way the TS template literal does, so a missing name reads "null".
func jsText(s *string) string {
	if s == nil {
		return "null"
	}
	return *s
}
