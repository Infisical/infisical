// Package service implements secret rotation use cases.
// Spec: backend/src/ee/services/secret-rotation-v2/secret-rotation-v2-service.ts.
package service

import (
	"context"
	"encoding/json"
	"log/slog"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretrotation/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretrotation/store"
	auditlog "github.com/infisical/api/internal/platform/audit"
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
	DeleteForResourceIDs(ctx context.Context, tx *pgtx.Tx, resourceIDs []string) error
	ListRotationResourceIDs(ctx context.Context, after *string, limit int) ([]string, error)
}

// Secrets writes the secrets a rotation maps. A nil tx reads outside a transaction.
type Secrets interface {
	// Seal encrypts values for the project and indexes them for the organization.
	Seal(ctx context.Context, projectID string, orgID uuid.UUID, values []SecretValue) ([]SealedSecret, error)
	// ReferencedKeys returns the keys among keys that other secrets reference at loc.
	ReferencedKeys(ctx context.Context, loc models.Location, keys []string) ([]string, error)
	ConflictingKeys(ctx context.Context, tx *pgtx.Tx, folderID uuid.UUID, keys []string) ([]string, error)
	Insert(ctx context.Context, tx *pgtx.Tx, in SecretsWrite) ([]uuid.UUID, error)
	UpdateValues(ctx context.Context, tx *pgtx.Tx, in SecretsWrite) error
	Rename(ctx context.Context, tx *pgtx.Tx, in SecretsRename) error
	Move(ctx context.Context, tx *pgtx.Tx, in SecretsMove) error
	DeleteShared(ctx context.Context, tx *pgtx.Tx, loc models.Location, keys []string) error
	// AfterChange invalidates the secret cache and syncs integrations of the folder.
	AfterChange(ctx context.Context, orgID uuid.UUID, loc models.Location) error
}

// Providers talk to the system whose credentials a rotation manages.
type Providers interface {
	Issue(ctx context.Context, target *Target, temporaryParameters json.RawMessage) (json.RawMessage, error)
	Rotate(ctx context.Context, target *Target, active, inactive json.RawMessage) (json.RawMessage, error)
	Revoke(ctx context.Context, target *Target, credentials []json.RawMessage) error
	Check(ctx context.Context, target *Target, active json.RawMessage) error
	SecretsPayload(target *Target, credentials json.RawMessage) ([]SecretValue, error)
}

// Connections hands out the app connection a rotation runs through.
type Connections interface {
	// ConnectForProject checks the actor may use the connection in the project and that its
	// app is one of apps.
	ConnectForProject(ctx context.Context, actor *auth.Identity, apps []string, connectionID uuid.UUID, projectID string) (*models.Connection, error)
}

// Projects answers questions about the project a rotation lives in.
type Projects interface {
	UsesSecretsV2(ctx context.Context, projectID string) (bool, error)
}

// Limits holds the organization's resource limits.
type Limits interface {
	AssertRotationsWithin(ctx context.Context, orgID uuid.UUID, used int, describe func(limitMax int) string) error
}

// Metrics records rotation outcomes on the infisical.secret_rotation.* instruments.
type Metrics interface {
	// RecordOutcome counts a rotation attempt; attemptsExhausted is true on the last attempt.
	RecordOutcome(ctx context.Context, rotationType models.Type, success, attemptsExhausted bool)
	// RecordStatusChange counts a rotation whose result flipped to "healthy" or "failed".
	RecordStatusChange(ctx context.Context, rotationType models.Type, newStatus string)
}

// Locks serializes work on a rotation across pods.
type Locks interface {
	IsRotating(ctx context.Context, rotationID uuid.UUID) (bool, error)
	// LockRotation fails with ErrLockHeld when another rotation of the same ID runs.
	LockRotation(ctx context.Context, rotationID uuid.UUID) (release func(), err error)
}

// Queue schedules rotation jobs.
type Queue interface {
	// EnqueueRotation runs job at nextRotationAt, or now when nil.
	EnqueueRotation(ctx context.Context, job RotationJob, nextRotationAt *time.Time) error
	EnqueueFailureNotification(ctx context.Context, rotation FailedRotation) error
}

type AuditRecorder interface {
	Record(ctx context.Context, actor *auth.Identity, in *auditlog.RecordInput)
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
	Connections Connections
	Projects    Projects
	Limits      Limits
	Locks       Locks
	Queue       Queue
	Audit       AuditRecorder
	Notifier    Notifier
	Metrics     Metrics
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
		creds, err := s.credentials(ctx, r)
		if err != nil {
			return nil, err
		}
		if err := s.deps.Providers.Revoke(ctx, targetOf(r), creds); err != nil {
			return nil, err
		}
	}
	err = s.deps.Runner.Run(ctx, func(ctx context.Context, rotations store.Store, tx *pgtx.Tx) error {
		if in.DeleteSecrets {
			if err := s.deps.Secrets.DeleteShared(ctx, tx, r.Location(), r.SecretsMapping().SecretKeys()); err != nil {
				return err
			}
		}
		if err := s.deps.Alerts.DeleteForResourceIDs(ctx, tx, []string{r.ID().String()}); err != nil {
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

// credentials decrypts the generated credentials: a JSON array of one or two provider objects.
func (s *Service) credentials(ctx context.Context, r *models.Rotation) ([]json.RawMessage, error) {
	plain, err := s.deps.Cipher.Decrypt(ctx, r.ProjectID(), r.EncryptedCredentials())
	if err != nil {
		return nil, err
	}
	var creds []json.RawMessage
	if err := json.Unmarshal(plain, &creds); err != nil {
		return nil, errutil.InternalServer("Failed to read secret rotation credentials").WithErr(err)
	}
	return creds, nil
}

func (s *Service) encryptCredentials(ctx context.Context, projectID string, creds []json.RawMessage) ([]byte, error) {
	plain, err := json.Marshal(creds)
	if err != nil {
		return nil, err
	}
	return s.deps.Cipher.Encrypt(ctx, projectID, plain)
}
