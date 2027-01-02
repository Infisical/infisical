package service_test

import (
	"context"
	"errors"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	notificationservice "github.com/infisical/api/internal/domain/platform/inappnotifications/service"
	"github.com/infisical/api/internal/domain/platform/projectaccessrequest/service"
	projectaccessrequesttest "github.com/infisical/api/internal/domain/platform/projectaccessrequest/testing"
	projectmodels "github.com/infisical/api/internal/domain/platform/projects/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/mail"
)

var errDenied = errors.New("denied")

type fixture struct {
	project      *projectmodels.Project
	orgDenied    bool
	isMember     bool
	members      []service.Member
	inviterRoles []string
	sent         []mail.Message
	notified     []notificationservice.CreateInput
}

func (f *fixture) FindIncludingDeleted(context.Context, string) (*projectmodels.Project, error) {
	return f.project, nil
}
func (f *fixture) AssertRequestAccess(context.Context, *auth.Identity, uuid.UUID) error {
	if f.orgDenied {
		return errDenied
	}
	return nil
}
func (f *fixture) HasProjectAccess(context.Context, *auth.Identity, string) bool { return f.isMember }
func (f *fixture) ListUserMembers(context.Context, string) ([]service.Member, error) {
	return f.members, nil
}
func (f *fixture) CustomRolesThatCanAddMembers(context.Context, string) ([]string, error) {
	return f.inviterRoles, nil
}
func (f *fixture) FindUser(context.Context, uuid.UUID) (*service.User, error) {
	email, first, last := "requester@example.com", "R", "Q"
	return &service.User{Email: &email, Username: email, FirstName: &first, LastName: &last}, nil
}
func (f *fixture) OrgName(context.Context, uuid.UUID) (string, error) { return "Acme", nil }
func (f *fixture) CreateUserNotifications(_ context.Context, n []notificationservice.CreateInput) error {
	f.notified = append(f.notified, n...)
	return nil
}
func (f *fixture) SendMail(_ context.Context, m mail.Message) (mail.Result, error) {
	f.sent = append(f.sent, m)
	return mail.Result{}, nil
}

func member(email string, roles ...service.MemberRole) service.Member {
	return service.Member{UserID: uuid.New(), Email: email, Roles: roles}
}

func setup(t *testing.T, projectType projectmodels.Type) (*service.Service, *fixture, *projectaccessrequesttest.FakeStore, *auth.Identity) {
	t.Helper()
	actor := &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()}
	project := projectmodels.New(projectmodels.NewInput{OrgID: actor.OrgID, Name: "Payments", Type: projectType}, time.Now())
	f := &fixture{
		project: project,
		members: []service.Member{
			member("inviter@example.com", service.MemberRole{Role: "custom", CustomRoleSlug: "inviter"}),
			member("reader@example.com", service.MemberRole{Role: "custom", CustomRoleSlug: "reader"}),
		},
		inviterRoles: []string{"inviter"},
	}
	store := projectaccessrequesttest.NewFakeStore()
	store.SetProjectOrg(project.ID(), actor.OrgID)
	svc := service.New(t.Context(), slog.Default(), &service.Deps{
		Store: store, Projects: f, OrgPermission: f, ProjectAccess: f, Members: f, Directory: f,
		Notifications: f, Mailer: f, SiteURL: "https://app.example.com",
	})
	return svc, f, store, actor
}

func TestRequestAccess_EmailsCustomRoleInvitersWhenNoAdmin(t *testing.T) {
	svc, f, store, actor := setup(t, projectmodels.TypeSecretManager)
	_, err := svc.RequestAccess(t.Context(), actor, f.project.ID(), "Need access to deploy.")
	require.NoError(t, err)
	require.Len(t, f.sent, 1)
	require.Equal(t, []string{"inviter@example.com"}, f.sent[0].Recipients)
	require.Empty(t, f.notified)
	require.Len(t, store.Requests(), 1)
	pending, err := svc.ListMyPending(t.Context(), actor)
	require.NoError(t, err)
	require.Len(t, pending, 1)
	require.Equal(t, f.project.ID(), pending[0].ProjectID)
}

func TestRequestAccess_NotifiesAndEmailsAdmins(t *testing.T) {
	svc, f, _, actor := setup(t, projectmodels.TypePAM)
	f.members = append(f.members, member("admin@example.com", service.MemberRole{Role: "admin"}))
	_, err := svc.RequestAccess(t.Context(), actor, f.project.ID(), "")
	require.NoError(t, err)
	require.Equal(t, []string{"admin@example.com"}, f.sent[0].Recipients)
	require.Equal(t, "Privileged Access Manager Access Request", f.sent[0].SubjectLine)
	require.Len(t, f.notified, 1)
	require.Equal(t, "/organizations/"+f.project.OrgID().String()+"/pam/access-management?selectedTab=members&requesterEmail=requester%40example.com", f.notified[0].Link)
}

func TestRequestAccess_Rejections(t *testing.T) {
	for _, comment := range []string{"", "   "} {
		svc, f, store, actor := setup(t, projectmodels.TypeSecretManager)
		_, err := svc.RequestAccess(t.Context(), actor, f.project.ID(), comment)
		require.ErrorContains(t, err, "A justification is required when requesting access to a Secrets Management project.")
		require.Empty(t, f.sent)
		require.Empty(t, store.Requests())
	}

	svc, f, store, actor := setup(t, projectmodels.TypePAM)
	f.orgDenied = true
	_, err := svc.RequestAccess(t.Context(), actor, f.project.ID(), "x")
	require.ErrorIs(t, err, errDenied)

	f.orgDenied, f.isMember = false, true
	_, err = svc.RequestAccess(t.Context(), actor, f.project.ID(), "x")
	require.ErrorContains(t, err, "User already has access to the project")

	f.isMember, f.inviterRoles = false, nil
	_, err = svc.RequestAccess(t.Context(), actor, f.project.ID(), "x")
	require.ErrorContains(t, err, "No users in this project have permission to grant you access.")

	f.project = nil
	_, err = svc.RequestAccess(t.Context(), actor, "missing", "x")
	require.ErrorContains(t, err, "Project with ID missing not found")
	require.Empty(t, f.sent)
	require.Empty(t, f.notified)
	require.Empty(t, store.Requests())
}

func TestListMyPending_NonUserGetsEmpty(t *testing.T) {
	svc, _, _, actor := setup(t, projectmodels.TypePAM)
	actor.Actor = auth.ActorTypeIdentity
	pending, err := svc.ListMyPending(t.Context(), actor)
	require.NoError(t, err)
	require.Empty(t, pending)
}
