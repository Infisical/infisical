package service

import (
	"context"
	"strings"

	"github.com/google/uuid"
	permsecretsvc "github.com/infisical/api/internal/platform/permission/secretmanager"
	"github.com/infisical/gocasl"

	"github.com/infisical/api/internal/domain/secretsmanager/secrets/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secrets/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Cipher encrypts secret fields and derives the blind index of a value.
type Cipher interface {
	Encrypt(plainText []byte) ([]byte, error)
	Decrypt(cipherText []byte) ([]byte, error)
	SecretBlindIndex(secretValue []byte) (string, error)
}

// Ciphers hands out the project and organization data-key ciphers.
type Ciphers interface {
	ProjectCipher(ctx context.Context, projectID string) (Cipher, error)
	OrganizationCipher(ctx context.Context, orgID uuid.UUID) (Cipher, error)
}

// Folder is where a write lands.
type Folder struct {
	ID          uuid.UUID
	EnvID       uuid.UUID
	Environment string
	EnvName     string
}

// Folders finds the folder at a path; (nil, nil) when it does not exist.
type Folders interface {
	FindFolder(ctx context.Context, projectID, environment, secretPath string) (*Folder, error)
}

// Tag is a project tag attached to a secret.
type Tag struct {
	ID    uuid.UUID
	Slug  string
	Color *string
}

// Tags loads tags of a project by ID; IDs of other projects are left out.
type Tags interface {
	ByID(ctx context.Context, projectID string, ids []uuid.UUID) ([]Tag, error)
}

// Approvals reports whether a secret change policy guards the path for this actor.
type Approvals interface {
	PolicyApplies(ctx context.Context, actor *auth.Identity, projectID, environment, secretPath string) (bool, error)
}

// Changed is what a committed write tells the rest of the system.
type Changed struct {
	Kind       ChangeKind
	ProjectID  string
	Folder     *Folder
	SecretPath string
	Secrets    []models.Record
	Shared     bool
	Reminder   *Reminder
}

// Reminder is the reminder a write asked to schedule on its secret.
type Reminder struct {
	Note       *string
	RepeatDays int
	Recipients []string
}

func reminderFor(note *string, repeatDays *int, recipients []string) *Reminder {
	if repeatDays == nil || *repeatDays <= 0 {
		return nil
	}
	return &Reminder{Note: note, RepeatDays: *repeatDays, Recipients: recipients}
}

// ChangeKind is what a write did to the secrets it reports.
type ChangeKind string

const (
	ChangeCreated ChangeKind = "created"
	ChangeUpdated ChangeKind = "updated"
	ChangeDeleted ChangeKind = "deleted"
)

// WriteEffects run after a write commits: cache invalidation, secret sync, reminders.
type WriteEffects interface {
	SecretsChanged(ctx context.Context, actor *auth.Identity, change *Changed) error
}

// WriteDeps are what the write use cases need on top of the read path.
type WriteDeps struct {
	Tx          pgtx.Runner[store.Store]
	Ciphers     Ciphers
	Folders     Folders
	Tags        Tags
	Approvals   Approvals
	HoneyTokens HoneyTokens
	Rotations   Rotations
	Effects     WriteEffects
}

// Rotations tells whether a secret is managed by a secret rotation.
type Rotations interface {
	IsRotated(ctx context.Context, secretID uuid.UUID) (bool, error)
}

// HoneyTokens tells whether a secret is the decoy value of a honey token.
type HoneyTokens interface {
	IsHoneyToken(ctx context.Context, secretID uuid.UUID) (bool, error)
}

// CreateInput is a single raw secret create.
type CreateInput struct {
	ProjectID             string
	Environment           string
	SecretPath            string
	SecretName            string
	Type                  models.Type
	SecretValue           string
	SecretComment         string
	SkipMultilineEncoding *bool
	TagIDs                []uuid.UUID
	ReminderNote          *string
	ReminderRepeatDays    *int
	HasMetadata           bool
}

// Created is the stored secret with the plaintext the caller sent and the tags it links.
type Created struct {
	Secret      models.Record
	Value       string
	Comment     string
	Environment string
	SecretPath  string
	Tags        []Tag
}

func forbidden(action string) error {
	return errutil.Forbidden("You are not allowed to %s on %s", action, project.SubSecrets).WithName("PermissionDenied")
}

func versionActor(actor *auth.Identity) models.Actor {
	a := models.Actor{Type: string(actor.Actor)}
	id := actor.ActorID
	switch actor.Actor {
	case auth.ActorTypeUser:
		a.UserID = &id
	case auth.ActorTypeIdentity:
		a.IdentityID = &id
	}
	return a
}

// Create follows secretService.createSecretRaw then secretV2BridgeService.createSecret, in the same check order.
func (s *Service) Create(ctx context.Context, actor *auth.Identity, in *CreateInput) (*Created, error) {
	if s.writes == nil {
		return nil, errutil.NotImplemented("Secret writes are not available on this server yet")
	}
	w := s.writes
	name, err := models.ValidateName(in.SecretName)
	if err != nil {
		return nil, err
	}
	if in.Type == models.TypeShared {
		applies, err := w.Approvals.PolicyApplies(ctx, actor, in.ProjectID, in.Environment, in.SecretPath)
		if err != nil {
			return nil, err
		}
		if applies {
			// TODO(port): secret-approvals-sharing
			return nil, errutil.NotImplemented("Secret changes that need approval are not available on this server yet")
		}
	}
	if in.HasMetadata {
		return nil, errutil.NotImplemented("Secret metadata is not available on this server yet")
	}
	ability, err := s.permission.SecretAbility(ctx, actor, in.ProjectID)
	if err != nil {
		return nil, err
	}
	folder, err := w.Folders.FindFolder(ctx, in.ProjectID, in.Environment, in.SecretPath)
	if err != nil {
		return nil, err
	}
	if folder == nil {
		return nil, errutil.NotFound("Folder with path '%s' in environment with slug '%s' not found", in.SecretPath, in.Environment).WithName("CreateSecret")
	}
	var userID *uuid.UUID
	if in.Type == models.TypePersonal {
		if actor.Actor != auth.ActorTypeUser {
			return nil, errutil.BadRequest("Must be user to create personal secret")
		}
		id := actor.ActorID
		userID = &id
	}
	shared, err := s.findShared(ctx, folder.ID, name)
	if err != nil {
		return nil, err
	}
	if in.Type == models.TypeShared && shared != nil {
		return nil, errutil.BadRequest("Secret '%s' already exists in path '%s' of environment '%s'", name, in.SecretPath, in.Environment)
	}
	if in.Type == models.TypePersonal && shared == nil {
		return nil, errutil.BadRequest("Failed to create personal secret override for no corresponding shared secret")
	}
	tags, err := w.Tags.ByID(ctx, in.ProjectID, in.TagIDs)
	if err != nil {
		return nil, err
	}
	if len(tags) != len(in.TagIDs) {
		return nil, errutil.NotFound("Tag not found. Found %s", joinSlugs(tags))
	}
	subject := project.SecretSubject{Environment: in.Environment, SecretPath: in.SecretPath, SecretName: name, SecretTags: slugList(tags)}
	if in.Type == models.TypePersonal {
		if !permsecretsvc.NewSecretAccessChecker(ability).CanDescribeSecret(in.Environment, in.SecretPath, name, subject.SecretTags) {
			return nil, forbidden("describeSecret")
		}
	} else if !gocasl.Can(ability, project.SecretActionCreate, subject) {
		return nil, forbidden("create")
	}

	secret, err := s.encryptNew(ctx, actor, in, name, folder.ID, userID)
	if err != nil {
		return nil, err
	}
	var created *models.Secret
	err = w.Tx.Run(ctx, func(ctx context.Context, secrets store.Store, _ *pgtx.Tx) error {
		// TODO(port): secret-folders-imports (folder commit "Secret Created" for shared secrets)
		created, err = secrets.Create(ctx, secret, versionActor(actor))
		return err
	})
	if err != nil {
		return nil, err
	}
	rec := created.Record()
	if err := w.Effects.SecretsChanged(ctx, actor, &Changed{
		Kind: ChangeCreated, ProjectID: in.ProjectID, Folder: folder, SecretPath: in.SecretPath, Secrets: []models.Record{rec},
		Shared: in.Type == models.TypeShared, Reminder: reminderFor(in.ReminderNote, in.ReminderRepeatDays, nil),
	}); err != nil {
		return nil, err
	}
	return &Created{Secret: rec, Value: in.SecretValue, Comment: in.SecretComment, Environment: in.Environment, SecretPath: in.SecretPath, Tags: tags}, nil
}

func (s *Service) findShared(ctx context.Context, folderID uuid.UUID, name string) (*models.Secret, error) {
	var found *models.Secret
	err := s.writes.Tx.Run(ctx, func(ctx context.Context, secrets store.Store, _ *pgtx.Tx) error {
		var err error
		found, err = secrets.Find(ctx, store.Key{FolderID: folderID, Key: name, Type: models.TypeShared})
		return err
	})
	return found, err
}

func (s *Service) encryptNew(ctx context.Context, actor *auth.Identity, in *CreateInput, name string, folderID uuid.UUID, userID *uuid.UUID) (*models.Secret, error) {
	projectCipher, err := s.writes.Ciphers.ProjectCipher(ctx, in.ProjectID)
	if err != nil {
		return nil, err
	}
	orgCipher, err := s.writes.Ciphers.OrganizationCipher(ctx, actor.OrgID)
	if err != nil {
		return nil, err
	}
	value, err := projectCipher.Encrypt([]byte(in.SecretValue))
	if err != nil {
		return nil, errutil.InternalServer("Failed to encrypt secret").WithErrf("encrypt value: %w", err)
	}
	var comment []byte
	if in.SecretComment != "" {
		if comment, err = projectCipher.Encrypt([]byte(in.SecretComment)); err != nil {
			return nil, errutil.InternalServer("Failed to encrypt secret").WithErrf("encrypt comment: %w", err)
		}
	}
	blind, orgBlind, err := blindIndexes(projectCipher, orgCipher, in.SecretValue)
	if err != nil {
		return nil, err
	}
	return models.New(models.NewInput{
		Key: name, Type: in.Type, UserID: userID, FolderID: folderID, EncryptedValue: value, EncryptedComment: comment,
		ReminderNote: in.ReminderNote, ReminderRepeatDays: in.ReminderRepeatDays, SkipMultilineEncoding: skipMultilineOrDefault(in.SkipMultilineEncoding),
		ValueBlindIndex: blind, OrgValueBlindIndex: orgBlind, TagIDs: in.TagIDs,
	})
}

// blindIndexes returns nil indexes for an empty value, as the TS create paths store NULL for it.
func blindIndexes(projectCipher, orgCipher Cipher, value string) (*string, *string, error) {
	if value == "" {
		return nil, nil, nil
	}
	blind, err := projectCipher.SecretBlindIndex([]byte(value))
	if err != nil {
		return nil, nil, errutil.InternalServer("Failed to index secret").WithErrf("blind index: %w", err)
	}
	orgBlind, err := orgCipher.SecretBlindIndex([]byte(value))
	if err != nil {
		return nil, nil, errutil.InternalServer("Failed to index secret").WithErrf("org blind index: %w", err)
	}
	return &blind, &orgBlind, nil
}

func slugList(tags []Tag) []string {
	out := make([]string, 0, len(tags))
	for _, tag := range tags {
		out = append(out, tag.Slug)
	}
	return out
}

func joinSlugs(tags []Tag) string { return strings.Join(slugList(tags), ",") }

// The column defaults to false, which is what TS stores when the field is omitted.
func skipMultilineOrDefault(v *bool) *bool {
	if v == nil {
		f := false
		return &f
	}
	return v
}
