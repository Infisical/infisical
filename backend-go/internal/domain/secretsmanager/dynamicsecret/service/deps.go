// Package service holds the dynamic secret and lease use cases.
// Spec: backend/src/ee/services/dynamic-secret/dynamic-secret-service.ts and
// backend/src/ee/services/dynamic-secret-lease/dynamic-secret-lease-service.ts.
package service

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/dynamicsecret/models"
	"github.com/infisical/api/internal/domain/secretsmanager/dynamicsecret/providers"
	"github.com/infisical/api/internal/domain/secretsmanager/dynamicsecret/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Stores are the stores a transaction binds.
type Stores struct {
	DynamicSecrets store.Store
}

// Project is the project a dynamic secret lives in.
type Project struct {
	ID    string
	Name  string
	OrgID uuid.UUID
}

// Projects finds projects. FindBySlug returns nil when the org has no project with the slug.
type Projects interface {
	FindBySlug(ctx context.Context, orgID, slug string) (*Project, error)
	FindByID(ctx context.Context, projectID string) (*Project, error)
}

// Folder is where a dynamic secret lives.
type Folder struct {
	ID          uuid.UUID
	ProjectID   string
	Environment string
	Path        string
}

// Folders resolves secret folders. Both return nil when absent.
type Folders interface {
	FindByPath(ctx context.Context, projectID, environment, secretPath string) (*Folder, error)
	FindByID(ctx context.Context, folderID uuid.UUID) (*Folder, error)
}

// Ability is the actor's project permission on dynamic secrets in a folder.
type Ability interface {
	Assert(action Action, environment, secretPath string, metadata []models.MetadataEntry) error
	Can(action Action, environment, secretPath string, metadata []models.MetadataEntry) bool
	// AssertAny passes when some rule grants the action on dynamic secrets, whatever its conditions.
	AssertAny(action Action) error
}

// EntraDirectory lists the users of a Microsoft Entra ID tenant.
type EntraDirectory interface {
	Users(ctx context.Context, tenantID, applicationID, clientSecret string) ([]providers.EntraUser, error)
}

// Permissions resolves the actor's permission in a secret-manager project.
type Permissions interface {
	ProjectAbility(ctx context.Context, actor *auth.Identity, projectID string) (Ability, error)
}

// License answers whether the org's plan includes dynamic secrets.
type License interface {
	HasDynamicSecrets(ctx context.Context, orgID string) bool
}

// Cipher encrypts with the project's secret-manager data key.
type Cipher interface {
	Encrypt(ctx context.Context, projectID string, plain []byte) ([]byte, error)
	Decrypt(ctx context.Context, projectID string, cipherText []byte) ([]byte, error)
}

// Revocations schedules the lease revocation jobs.
type Revocations interface {
	Schedule(ctx context.Context, leaseID, dynamicSecretID uuid.UUID, expireAt time.Time) error
	Cancel(ctx context.Context, leaseID uuid.UUID) error
	CancelRestored(ctx context.Context, leaseID uuid.UUID) error
	QueueFailed(ctx context.Context, leaseID, dynamicSecretID uuid.UUID) error
	Prune(ctx context.Context, dynamicSecretID uuid.UUID) error
	QueueFailureEmail(ctx context.Context, leaseID, dynamicSecretID uuid.UUID) error
}

// Actors names the actor a lease is taken by: a user's username or an identity's name, "" when gone.
type Actors interface {
	Name(ctx context.Context, actor *auth.Identity) (string, error)
}

// PasswordRules finds the merged generated-password constraints of the active secret validation rules
// covering a secret path, nil when no rule covers it.
type PasswordRules interface {
	GeneratedPasswordConstraints(ctx context.Context, projectID, environment, secretPath, provider string) (*providers.PasswordConstraints, error)
}

// Deps lists every dependency of the service.
type Deps struct {
	Store         store.Store
	Tx            pgtx.Runner[Stores]
	Projects      Projects
	Folders       Folders
	Permissions   Permissions
	License       License
	Cipher        Cipher
	Providers     *providers.Registry
	Revocations   Revocations
	EntraID       EntraDirectory
	Actors        Actors
	PasswordRules PasswordRules
	// FailureRecipients, Mailer and SiteURL send the email about a lease that could not be revoked.
	FailureRecipients FailureRecipients
	Mailer            Mailer
	SiteURL           string
	MaxLeaseLimit     int
	Now               func() time.Time
}
