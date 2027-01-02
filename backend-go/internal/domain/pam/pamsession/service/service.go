// Package service holds the PAM session lifecycle rules: who may list, read, end and terminate a
// session, and what a gateway receives when it fetches a session's credentials.
// Spec: backend/src/ee/services/pam-session/pam-session-service.ts.
package service

import (
	"context"
	"log/slog"
	"net"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/pamsession/models"
	"github.com/infisical/api/internal/domain/pam/pamsession/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// Action is a PAM resource permission action (PamResourcePermissionActions).
type Action string

const (
	ActionViewSessions      Action = "view-sessions"
	ActionTerminateSessions Action = "terminate-sessions"
	ActionLaunchSessions    Action = "launch-sessions"
)

// Permission is what the session rules need from the PAM permission service.
type Permission interface {
	// ProductMembership refuses an actor outside the PAM project and reports whether it is the product admin.
	ProductMembership(ctx context.Context, actor *auth.Identity, projectID string) (isAdmin bool, err error)
	// ResourcesAllowing lists the folders and accounts on which the actor holds a role granting action.
	ResourcesAllowing(ctx context.Context, actor *auth.Identity, projectID string, action Action) (folderIDs, accountIDs []uuid.UUID, err error)
	// AssertAccountAccess refuses the action on the account unless a folder or account role grants it.
	AssertAccountAccess(ctx context.Context, actor *auth.Identity, projectID string, accountID uuid.UUID, folderID *uuid.UUID, action Action) error
}

// Projects finds the organization's PAM project, the one every /api/v1/pam route works in.
type Projects interface {
	PamProjectID(ctx context.Context, orgID uuid.UUID) (string, error)
}

// Accounts reads the PAM account a session was launched against.
type Accounts interface {
	// FindFolder returns the account's folder (nil at the root); found is false when the account does not exist.
	FindFolder(ctx context.Context, accountID uuid.UUID) (folderID *uuid.UUID, found bool, err error)
}

// RecordingKeys wraps and unwraps a session recording key with the project's data key.
type RecordingKeys interface {
	Encrypt(ctx context.Context, projectID string, plaintext []byte) ([]byte, error)
	Decrypt(ctx context.Context, projectID string, ciphertext []byte) ([]byte, error)
}

// Events publishes lifecycle events other instances act on.
type Events interface {
	SessionTerminated(ctx context.Context, sessionID uuid.UUID)
}

// Gateways tells a gateway to cut a session's live tunnel. It runs in the background and only logs failures.
type Gateways interface {
	CancelSession(ctx context.Context, in CancelInput)
}

type CancelInput struct {
	SessionID   uuid.UUID
	GatewayID   uuid.UUID
	AccountType string
	Actor       models.Owner
	ActorEmail  string
}

// Users reads the email shown to a gateway as the actor cancelling a session.
type Users interface {
	Email(ctx context.Context, userID uuid.UUID) (string, error)
}

type Deps struct {
	Store            store.Store
	Projects         Projects
	Permission       Permission
	Accounts         Accounts
	AccountSecrets   AccountSecrets
	GatewayDirectory GatewayDirectory
	Connector        GatewayConnector
	Limits           LaunchLimits
	Tickets          WebAccessTicketIssuer

	Telemetry Telemetry

	// ActivityExportEnabled is whether audit log streams and audit log generation are on.
	ActivityExportEnabled bool
	ActivityStreams       ActivityStreams
	ActivityQueue         ActivityExportQueue
	Actors                ActorProfiles
	// LookupSRV resolves a MongoDB SRV host; it defaults to the system resolver.
	LookupSRV func(host string) ([]*net.SRV, error)
	Keys      RecordingKeys
	Events    Events
	Gateways  Gateways
	Users     Users
	Audit     Auditor

	Chunks           store.ChunkStore
	RecordingConfigs RecordingConfigs
	Counter          ByteCounter

	Queue Scheduler
	Now   func() time.Time
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	if deps.LookupSRV == nil {
		deps.LookupSRV = func(host string) ([]*net.SRV, error) {
			_, records, err := net.LookupSRV("mongodb", "tcp", host)
			return records, err
		}
	}
	if deps.Now == nil {
		deps.Now = time.Now
	}
	return &Service{logger: logger.With(slog.String("service", "pam-session")), deps: deps}
}

type ListInput struct {
	Offset int
	Limit  int
	Search string
	Status *models.Status
}

func (s *Service) List(ctx context.Context, actor *auth.Identity, in ListInput) ([]models.Listed, int, error) {
	projectID, err := s.deps.Projects.PamProjectID(ctx, actor.OrgID)
	if err != nil {
		return nil, 0, err
	}
	isAdmin, err := s.deps.Permission.ProductMembership(ctx, actor, projectID)
	if err != nil {
		return nil, 0, err
	}
	folderIDs, accountIDs, err := s.deps.Permission.ResourcesAllowing(ctx, actor, projectID, ActionViewSessions)
	if err != nil {
		return nil, 0, err
	}
	return s.deps.Store.ListAccessible(ctx, projectID, store.ListFilter{
		FolderIDs: folderIDs, AccountIDs: accountIDs, IncludeOrphaned: isAdmin,
		Search: in.Search, Status: in.Status, Offset: in.Offset, Limit: in.Limit,
	})
}

func (s *Service) Get(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*models.Listed, error) {
	projectID, err := s.deps.Projects.PamProjectID(ctx, actor.OrgID)
	if err != nil {
		return nil, err
	}
	found, err := s.deps.Store.FindByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if found == nil || !found.Session.BelongsToProject(projectID) {
		return nil, errutil.NotFound("Session not found")
	}
	if err := s.checkSession(ctx, actor, found.Session, ActionViewSessions); err != nil {
		return nil, err
	}
	return found, nil
}

// checkSession applies the account's folder and account roles; a session whose account was
// deleted is left to the product admin.
func (s *Service) checkSession(ctx context.Context, actor *auth.Identity, session *models.Session, action Action) error {
	if accountID := session.AccountID(); accountID != nil {
		folderID, _, err := s.deps.Accounts.FindFolder(ctx, *accountID)
		if err != nil {
			return err
		}
		return s.deps.Permission.AssertAccountAccess(ctx, actor, session.ProjectID(), *accountID, folderID, action)
	}
	isAdmin, err := s.deps.Permission.ProductMembership(ctx, actor, session.ProjectID())
	if err != nil {
		return err
	}
	if !isAdmin {
		return errutil.Forbidden("Only a project admin can access a session whose account has been deleted")
	}
	return nil
}

// Ended is what the end routes audit; AlreadyEnded means another caller ended the session first.
type Ended struct {
	Session      *models.Session
	AlreadyEnded bool
}

func (s *Service) EndFromGateway(ctx context.Context, gatewayID uuid.UUID, id uuid.UUID) (*Ended, error) {
	found, err := s.findServedBy(ctx, id, gatewayID)
	if err != nil {
		return nil, err
	}
	ended, err := s.deps.Store.End(ctx, id)
	if err != nil {
		return nil, err
	}
	if ended != nil {
		s.deps.Telemetry.SessionEnded(ctx, ended, EndCompleted)
	}
	return &Ended{Session: found, AlreadyEnded: ended == nil}, nil
}

// EndOwn ends a session for the user or identity that launched it. A session through a gateway is
// left to the gateway, which would otherwise keep serving it while the list shows it as ended.
func (s *Service) EndOwn(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*Ended, error) {
	found, err := s.deps.Store.FindByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if found == nil || !found.Session.IsOwnedBy(ownerKind(actor), actor.ActorID) {
		return nil, errutil.NotFound("Session '%s' not found", id)
	}
	session := found.Session
	if _, err := s.deps.Permission.ProductMembership(ctx, actor, session.ProjectID()); err != nil {
		return nil, err
	}
	if session.RunsThroughGateway() {
		return nil, errutil.BadRequest("Session '%s' runs through a gateway, so it ends when you close it in the CLI", id)
	}
	ended, err := s.deps.Store.End(ctx, id)
	if err != nil {
		return nil, err
	}
	if ended != nil {
		s.deps.Telemetry.SessionEnded(ctx, ended, EndCompleted)
	}
	return &Ended{Session: session, AlreadyEnded: ended == nil}, nil
}

func ownerKind(actor *auth.Identity) models.OwnerKind {
	if actor.Actor == auth.ActorTypeIdentity {
		return models.OwnerIdentity
	}
	return models.OwnerUser
}

// Terminate cuts a live session short. The gateway is told in the background; a user who is
// not found is named to it with an empty email, as in TS.
func (s *Service) Terminate(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*models.Session, error) {
	projectID, err := s.deps.Projects.PamProjectID(ctx, actor.OrgID)
	if err != nil {
		return nil, err
	}
	found, err := s.deps.Store.FindByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if found == nil || !found.Session.BelongsToProject(projectID) {
		return nil, errutil.NotFound("Session not found")
	}
	session := found.Session
	if session.IsFinished() {
		return nil, errutil.BadRequest("Session is not active")
	}
	if err := s.checkSession(ctx, actor, session, ActionTerminateSessions); err != nil {
		return nil, err
	}
	terminated, err := s.deps.Store.Terminate(ctx, id)
	if err != nil {
		return nil, err
	}
	if terminated == nil {
		return nil, errutil.BadRequest("Session could not be terminated")
	}
	s.deps.Events.SessionTerminated(ctx, id)
	if gatewayID := session.GatewayID(); gatewayID != nil {
		email, err := s.deps.Users.Email(ctx, actor.ActorID)
		if err != nil {
			return nil, err
		}
		s.deps.Gateways.CancelSession(ctx, CancelInput{
			SessionID: id, GatewayID: *gatewayID, AccountType: session.AccountType(),
			Actor: models.Owner{Kind: models.OwnerUser, ID: actor.ActorID}, ActorEmail: email,
		})
	}
	return terminated, nil
}

func (s *Service) findServedBy(ctx context.Context, id, gatewayID uuid.UUID) (*models.Session, error) {
	found, err := s.deps.Store.FindByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if found == nil || !found.Session.IsServedBy(gatewayID) {
		return nil, errutil.NotFound("Session not found")
	}
	return found.Session, nil
}
