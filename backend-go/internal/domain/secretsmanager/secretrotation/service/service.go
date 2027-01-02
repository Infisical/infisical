// Package service implements secret rotation use cases.
// Spec: backend/src/ee/services/secret-rotation-v2/secret-rotation-v2-service.ts.
package service

import (
	"context"
	"log/slog"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretrotation/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretrotation/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Ability is the actor's project permission (casl.Ability).
type Ability interface {
	Can(action, subject string, fields map[string]any) bool
	Assert(action, subject string, fields map[string]any) error
}

// Permissions resolves the actor's secret permission, including folder grants.
type Permissions interface {
	SecretsPermission(ctx context.Context, actor *auth.Identity, projectID string) (Ability, error)
}

// License answers plan questions for the actor's organization.
type License interface {
	HasSecretRotation(ctx context.Context, orgID uuid.UUID) bool
}

// Cipher encrypts with the project's secret manager data key.
type Cipher interface {
	Encrypt(ctx context.Context, projectID string, plaintext []byte) ([]byte, error)
	Decrypt(ctx context.Context, projectID string, ciphertext []byte) ([]byte, error)
}

// Folders resolves a secret path to a folder.
type Folders interface {
	FindByPath(ctx context.Context, projectID, environment, secretPath string) (*models.Location, error)
}

// Alerts removes the alerts configured on deleted rotations.
type Alerts interface {
	DeleteForRotations(ctx context.Context, tx *pgtx.Tx, rotationIDs []uuid.UUID) error
}

// Secrets writes the secrets a rotation maps.
type Secrets interface {
	DeleteShared(ctx context.Context, tx *pgtx.Tx, loc models.Location, keys []string) error
	// AfterChange invalidates the secret cache and syncs integrations of the folder.
	AfterChange(ctx context.Context, orgID uuid.UUID, loc models.Location) error
}

// Providers issue and revoke credentials at the system a rotation manages.
type Providers interface {
	Revoke(ctx context.Context, actor *auth.Identity, rotation *models.Rotation, credentials []byte) error
}

type Deps struct {
	Store       store.Store
	Runner      pgtx.Runner[store.Store]
	Permissions Permissions
	License     License
	Cipher      Cipher
	Folders     Folders
	Alerts      Alerts
	Secrets     Secrets
	Providers   Providers
	Clock       models.Clock
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger, deps: deps}
}

// View is a rotation with its last rotation message decrypted.
type View struct {
	Rotation            *models.Rotation
	LastRotationMessage *string
}

func subjectFields(r *models.Rotation) map[string]any {
	return map[string]any{
		"environment": r.Location().EnvSlug, "secretPath": r.Location().FolderPath,
		"connectionId": r.Connection().ID.String(),
	}
}

func (s *Service) assertPlan(ctx context.Context, actor *auth.Identity, message string) error {
	if !s.deps.License.HasSecretRotation(ctx, actor.OrgID) {
		return errutil.BadRequest("%s", message)
	}
	return nil
}

func (s *Service) ability(ctx context.Context, actor *auth.Identity, projectID string) (Ability, error) {
	return s.deps.Permissions.SecretsPermission(ctx, actor, projectID)
}

func (s *Service) view(ctx context.Context, r *models.Rotation) (*View, error) {
	v := &View{Rotation: r}
	if msg := r.EncryptedLastMessage(); len(msg) > 0 {
		plain, err := s.deps.Cipher.Decrypt(ctx, r.ProjectID(), msg)
		if err != nil {
			return nil, err
		}
		text := string(plain)
		v.LastRotationMessage = &text
	}
	return v, nil
}

func notFoundByID(t models.Type, id uuid.UUID) error {
	return errutil.NotFound(`Could not find %s Rotation with ID "%s"`, t.Name(), id)
}

// List returns the project's rotations the actor may read, optionally of one type.
func (s *Service) List(ctx context.Context, actor *auth.Identity, projectID string, rotationType *models.Type) ([]*View, error) {
	if err := s.assertPlan(ctx, actor, "Failed to access secret rotations due to plan restriction. Upgrade plan to access secret rotations."); err != nil {
		return nil, err
	}
	ability, err := s.ability(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	if err := ability.Assert(project.SecretRotationActionRead.Name(), project.SubSecretRotation, nil); err != nil {
		return nil, err
	}
	rotations, err := s.deps.Store.ListByProject(ctx, projectID, rotationType)
	if err != nil {
		return nil, err
	}
	views := make([]*View, 0, len(rotations))
	for _, r := range rotations {
		if !ability.Can(project.SecretRotationActionRead.Name(), project.SubSecretRotation, subjectFields(r)) {
			continue
		}
		v, err := s.view(ctx, r)
		if err != nil {
			return nil, err
		}
		views = append(views, v)
	}
	return views, nil
}

// GetByID returns one rotation of the given type.
func (s *Service) GetByID(ctx context.Context, actor *auth.Identity, rotationType models.Type, id uuid.UUID) (*View, error) {
	if err := s.assertPlan(ctx, actor, "Failed to access secret rotation due to plan restriction. Upgrade plan to access secret rotations."); err != nil {
		return nil, err
	}
	r, err := s.deps.Store.FindByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if r == nil {
		return nil, notFoundByID(rotationType, id)
	}
	if err := s.assertOn(ctx, actor, r, project.SecretRotationActionRead.Name()); err != nil {
		return nil, err
	}
	if err := r.AssertType(rotationType); err != nil {
		return nil, err
	}
	return s.view(ctx, r)
}

func (s *Service) assertOn(ctx context.Context, actor *auth.Identity, r *models.Rotation, action string) error {
	ability, err := s.ability(ctx, actor, r.ProjectID())
	if err != nil {
		return err
	}
	return ability.Assert(action, project.SubSecretRotation, subjectFields(r))
}

// GetByNameInput addresses a rotation by its folder.
type GetByNameInput struct {
	Type        models.Type
	Name        string
	ProjectID   string
	Environment string
	SecretPath  string
}

// GetByName returns one rotation by name within a folder.
func (s *Service) GetByName(ctx context.Context, actor *auth.Identity, in GetByNameInput) (*View, error) {
	if err := s.assertPlan(ctx, actor, "Failed to access secret rotation due to plan restriction. Upgrade plan to access secret rotations."); err != nil {
		return nil, err
	}
	folder, err := s.deps.Folders.FindByPath(ctx, in.ProjectID, in.Environment, in.SecretPath)
	if err != nil {
		return nil, err
	}
	if folder == nil {
		return nil, errutil.BadRequest(`Could not find folder with path "%s" in environment "%s" for project with ID "%s"`, in.SecretPath, in.Environment, in.ProjectID)
	}
	r, err := s.deps.Store.FindByName(ctx, folder.FolderID, in.Name)
	if err != nil {
		return nil, err
	}
	if r == nil {
		return nil, errutil.NotFound(`Could not find %s Rotation with name "%s"`, in.Type.Name(), in.Name)
	}
	if err := s.assertOn(ctx, actor, r, project.SecretRotationActionRead.Name()); err != nil {
		return nil, err
	}
	if err := r.AssertType(in.Type); err != nil {
		return nil, err
	}
	return s.view(ctx, r)
}

// GeneratedCredentials returns the rotation and its decrypted credentials (a JSON array).
func (s *Service) GeneratedCredentials(ctx context.Context, actor *auth.Identity, rotationType models.Type, id uuid.UUID) (*models.Rotation, []byte, error) {
	if err := s.assertPlan(ctx, actor, "Failed to access secret rotation credentials due to plan restriction. Upgrade plan to access secret rotations credentials."); err != nil {
		return nil, nil, err
	}
	r, err := s.deps.Store.FindByID(ctx, id)
	if err != nil {
		return nil, nil, err
	}
	if r == nil {
		return nil, nil, notFoundByID(rotationType, id)
	}
	if err := s.assertOn(ctx, actor, r, project.SecretRotationActionReadGeneratedCreds.Name()); err != nil {
		return nil, nil, err
	}
	if err := r.AssertType(rotationType); err != nil {
		return nil, nil, err
	}
	creds, err := s.deps.Cipher.Decrypt(ctx, r.ProjectID(), r.EncryptedCredentials())
	if err != nil {
		return nil, nil, err
	}
	return r, creds, nil
}

// DeleteInput selects what else goes with the rotation.
type DeleteInput struct {
	Type                       models.Type
	ID                         uuid.UUID
	DeleteSecrets              bool
	RevokeGeneratedCredentials bool
}

// Delete removes the rotation and its alerts, optionally its secrets, and optionally revokes
// its credentials first; a failed revoke keeps the rotation.
func (s *Service) Delete(ctx context.Context, actor *auth.Identity, in DeleteInput) (*View, error) {
	r, err := s.deps.Store.FindByID(ctx, in.ID)
	if err != nil {
		return nil, err
	}
	if r == nil {
		return nil, notFoundByID(in.Type, in.ID)
	}
	if err := s.assertOn(ctx, actor, r, project.SecretRotationActionDelete.Name()); err != nil {
		return nil, err
	}
	if err := r.AssertType(in.Type); err != nil {
		return nil, err
	}
	view, err := s.view(ctx, r)
	if err != nil {
		return nil, err
	}
	if in.RevokeGeneratedCredentials {
		if err := r.Type().AssertSupported(); err != nil {
			return nil, err
		}
		creds, err := s.deps.Cipher.Decrypt(ctx, r.ProjectID(), r.EncryptedCredentials())
		if err != nil {
			return nil, err
		}
		if err := s.deps.Providers.Revoke(ctx, actor, r, creds); err != nil {
			return nil, err
		}
	}
	err = s.deps.Runner.Run(ctx, func(ctx context.Context, rotations store.Store, tx *pgtx.Tx) error {
		if in.DeleteSecrets {
			if err := s.deps.Secrets.DeleteShared(ctx, tx, r.Location(), r.SecretsMapping().SecretKeys()); err != nil {
				return err
			}
		}
		if err := s.deps.Alerts.DeleteForRotations(ctx, tx, []uuid.UUID{r.ID()}); err != nil {
			return err
		}
		return rotations.Delete(ctx, r.ID())
	})
	if err != nil {
		return nil, err
	}
	if in.DeleteSecrets {
		if err := s.deps.Secrets.AfterChange(ctx, r.Connection().OrgID, r.Location()); err != nil {
			return nil, err
		}
	}
	return view, nil
}

func (s *Service) now() time.Time {
	if s.deps.Clock.Now != nil {
		return s.deps.Clock.Now()
	}
	return time.Now()
}
