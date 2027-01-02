// Package service holds the approval use cases. Products plug in by registering a Type; everything about
// policies, requests and grants that is the same for every product lives here.
package service

import (
	"context"
	"log/slog"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/approvals/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// ProjectRoles answers whether an actor holds a role in a project. It returns a 403 for an actor with no
// access to the project at all.
type ProjectRoles interface {
	HasProjectRole(ctx context.Context, actor *auth.Identity, projectID, role string) (bool, error)
}

// ProjectMembers lists the users who are members of a project.
type ProjectMembers interface {
	ListProjectUserIDs(ctx context.Context, orgID, projectID string) ([]string, error)
}

// AutoApprovalConfigs reports which policies store auto-approval inputs or rules.
type AutoApprovalConfigs interface {
	PoliciesWithConfig(ctx context.Context, policyIDs []string) (map[string]bool, error)
}

type ProjectAccess interface {
	AssertProjectAccess(ctx context.Context, actor *auth.Identity, projectID string) error
	CanProject(ctx context.Context, actor *auth.Identity, projectID, action, subject string) (bool, error)
}

type OrgAccess interface {
	AssertOrgMember(ctx context.Context, actor *auth.Identity, orgID string) error
}

type UserGroups interface {
	UserGroupIDs(ctx context.Context, actor *auth.Identity, tx *pgtx.Tx) ([]string, error)
}

// Cipher encrypts and decrypts with one data key.
type Cipher interface {
	Encrypt(plainText []byte) ([]byte, error)
	Decrypt(cipherTextBlob []byte) ([]byte, error)
}

// ProjectCiphers returns the cipher of a project's secret-manager data key.
type ProjectCiphers interface {
	ProjectCipher(ctx context.Context, projectID string) (Cipher, error)
}

// OutboxEvent is an event written to the transactional outbox.
type OutboxEvent struct {
	ID   uuid.UUID
	Type string
	Data any
}

// Outbox writes events in the caller's transaction, so they commit or roll back with it.
type Outbox interface {
	EmitIn(ctx context.Context, tx *pgtx.Tx, events []OutboxEvent) error
}

type Deps struct {
	// Tx runs a use case's writes in one transaction; Stores reads outside one.
	Tx             pgtx.Runner[store.Stores]
	Stores         store.Stores
	ProjectRoles   ProjectRoles
	ProjectMembers ProjectMembers
	ProjectAccess  ProjectAccess
	OrgAccess      OrgAccess
	UserGroups     UserGroups
	AutoApproval   AutoApprovalConfigs
	ProjectCiphers ProjectCiphers
	Outbox         Outbox
	Now            func() time.Time
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
	types  registry
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	if deps.Now == nil {
		deps.Now = time.Now
	}
	return &Service{logger: logger, deps: deps}
}

// RegisterType adds a product's approval type. Call it while wiring, before the server takes requests.
func (s *Service) RegisterType(t *Type) { s.types.register(t) }
