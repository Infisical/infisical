// Package service holds the app connection rules: who may see, create, change and delete a
// connection (Service), and how other domains get to use one (the access methods in access.go).
// Spec: backend/src/domains/platform/app-connections/ce/services/{app-connections,connection-access}/service.ts.
package service

import (
	"context"
	"log/slog"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/domain/platform/appconnection/store"
	telemetrymodels "github.com/infisical/api/internal/domain/platform/telemetry/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/mail"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Action is a permission action on app connections. Org and project permissions name the same ones.
type Action string

const (
	ActionRead              Action = "read"
	ActionCreate            Action = "create"
	ActionEdit              Action = "edit"
	ActionDelete            Action = "delete"
	ActionConnect           Action = "connect"
	ActionRotateCredentials Action = "rotate-credentials"
)

// Checker is an actor's permission in one organization or project.
type Checker interface {
	// Can and Assert check the action on one connection, or on connections in general when
	// connectionID is empty. Assert returns the 403 the API answers with.
	Can(action Action, connectionID string) bool
	Assert(action Action, connectionID string) error
	// AssertAttachGateways checks the organization's attach-gateways permission. Only an
	// organization Checker is asked.
	AssertAttachGateways() error
}

// Permission resolves the actor's permission. A project connection answers to its project's
// permissions, an organization connection to its organization's.
type Permission interface {
	Org(ctx context.Context, actor *auth.Identity, orgID uuid.UUID) (Checker, error)
	Project(ctx context.Context, actor *auth.Identity, projectID string) (Checker, error)
}

// Projects is what this service needs from the projects domain.
type Projects interface {
	// FindProjectType returns found false when the project does not exist.
	FindProjectType(ctx context.Context, projectID string) (projectType models.ProjectType, found bool, err error)
}

// Cipher seals what a connection stores with the data key of the project it lives in, or of its organization.
type Cipher interface {
	Encrypt(ctx context.Context, scope models.Scope, plaintext []byte) ([]byte, error)
	Decrypt(ctx context.Context, scope models.Scope, ciphertext []byte) ([]byte, error)
}

// PlanFeatures are the plan features app connections are gated on.
type PlanFeatures struct {
	Gateway                  bool
	EnterpriseAppConnections bool
}

// Plan reads the organization's plan.
type Plan interface {
	Features(ctx context.Context, orgID uuid.UUID) (PlanFeatures, error)
	// AssertAppConnectionsWithin refuses with the resource limit error when one more connection
	// would pass the plan's cap. used is only called when the plan has a cap; describe builds the message.
	AssertAppConnectionsWithin(ctx context.Context, orgID uuid.UUID, used func(ctx context.Context) (int, error), describe func(limit int) string) error
}

// Gateways is what this service needs from the gateway domain.
type Gateways interface {
	// AssertAttachable: the gateway exists in the org (404 otherwise) and the org allows attaching
	// it directly rather than only through a pool.
	AssertAttachable(ctx context.Context, gatewayID, orgID uuid.UUID) error
	// AssertPoolAttachable: the actor may attach the pool and it has a gateway to route through.
	AssertPoolAttachable(ctx context.Context, actor *auth.Identity, poolID, orgID uuid.UUID) error
	// RunWithPoolFailover runs work through a healthy pool member, moving to the next one when it
	// fails to connect, and returns the gateway that worked. Validation only dials and reads, so
	// retrying on another member is safe.
	RunWithPoolFailover(ctx context.Context, poolID uuid.UUID, method models.Method, work func(ctx context.Context, gatewayID uuid.UUID) error) (uuid.UUID, error)
}

// GitHubApps answers where a bring-your-own GitHub App may be used.
type GitHubApps interface {
	// IsOrgApp reports whether the app exists in the org and belongs to the org rather than a project.
	IsOrgApp(ctx context.Context, gitHubAppID string, orgID uuid.UUID) (bool, error)
}

type Telemetry interface {
	Record(ctx context.Context, actor *auth.Identity, event telemetrymodels.Event, properties map[string]any)
}

type RotationLocker interface {
	LockRotation(context.Context, uuid.UUID) (func(context.Context) error, error)
}

// RotationFailureRecipients are the admins of the connection's project, or of its org for an org
// connection.
type RotationFailureRecipients struct {
	Emails      []string
	UserIDs     []uuid.UUID
	ProjectName string
}

type RotationRecipientFinder interface {
	FindRotationFailureRecipients(ctx context.Context, orgID uuid.UUID, projectID string) (*RotationFailureRecipients, error)
}

type RotationMailer interface {
	SendMail(ctx context.Context, message mail.Message) (mail.Result, error)
}

// UserNotification is one in-app notification for a user.
type UserNotification struct {
	UserID uuid.UUID
	OrgID  uuid.UUID
	Title  string
	Body   string
	Link   string
}

type UserNotifier interface {
	NotifyCredentialRotationFailed(ctx context.Context, notifications []UserNotification) error
}

type RotationFailureDeps struct {
	Recipients    RotationRecipientFinder
	Mailer        RotationMailer
	Notifications UserNotifier
	SiteURL       string
}

// Stores are the stores a transaction gets.
type Stores struct {
	Connections store.Store
	Usage       store.UsageStore
	Rotations   store.CredentialRotationStore
}

type Deps struct {
	Rotations  store.CredentialRotationStore
	Rotation   RotationDeps
	Store      store.Store
	Tx         pgtx.Runner[Stores]
	Permission Permission
	Projects   Projects
	Cipher     Cipher
	Plan       Plan
	Gateways   Gateways
	GitHubApps GitHubApps
	JobSlots   JobSlots
	Telemetry  Telemetry
	// Catalog is which providers each product accepts.
	Catalog models.ProductCatalog
	// Providers is what provider code may use when it validates credentials.
	Providers *registry.Deps
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger.With(slog.String("service", "app-connection")), deps: deps}
}
