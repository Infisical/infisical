package service

import (
	"context"

	"github.com/google/uuid"
	"github.com/infisical/gocasl"

	"github.com/infisical/api/internal/domain/secretsmanager/secrets/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secrets/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/project"
	permsecretsvc "github.com/infisical/api/internal/platform/permission/secretmanager"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// UpdateInput is a single raw secret update. Nil fields are left unchanged.
type UpdateInput struct {
	ProjectID             string
	Environment           string
	SecretPath            string
	SecretName            string
	Type                  models.Type
	NewSecretName         *string
	SecretValue           *string
	SecretComment         *string
	SkipMultilineEncoding *bool
	// TagIDs replaces the secret's tags when non-nil.
	TagIDs             []uuid.UUID
	ReminderNote       *string
	ReminderRepeatDays *int
	ReminderRecipients []string
	HasMetadata        bool
}

// Updated echoes the plaintext the caller sent, as the TS response does, not the stored values.
type Updated struct {
	Secret      models.Record
	Value       string
	Comment     string
	ValueHidden bool
	Tags        []Tag
}

// Update follows secretService.updateSecretRaw then secretV2BridgeService.updateSecret, in the same check order.
func (s *Service) Update(ctx context.Context, actor *auth.Identity, in *UpdateInput) (*Updated, error) {
	if s.writes == nil {
		return nil, errutil.NotImplemented("Secret writes are not available on this server yet")
	}
	w := s.writes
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
	ability, err := s.permission.SecretAbility(ctx, actor, in.ProjectID)
	if err != nil {
		return nil, err
	}
	if in.HasMetadata {
		return nil, errutil.NotImplemented("Secret metadata is not available on this server yet")
	}
	if in.NewSecretName != nil && *in.NewSecretName == "" {
		return nil, errutil.BadRequest("New secret name cannot be empty")
	}
	folder, err := w.Folders.FindFolder(ctx, in.ProjectID, in.Environment, in.SecretPath)
	if err != nil {
		return nil, err
	}
	if folder == nil {
		return nil, errutil.NotFound("Folder with path '%s' in environment with slug '%s' not found", in.SecretPath, in.Environment).WithName("UpdateSecret")
	}
	if in.Type == models.TypePersonal && actor.Actor != auth.ActorTypeUser {
		return nil, errutil.BadRequest("Must be user to create personal secret")
	}
	if in.NewSecretName != nil && in.Type == models.TypePersonal {
		return nil, errutil.BadRequest("Personal secret cannot change the key name")
	}
	checker := permsecretsvc.NewSecretAccessChecker(ability)
	var target *models.Secret
	if in.Type == models.TypePersonal {
		if target, err = s.personalTarget(ctx, actor, checker, folder.ID, in); err != nil {
			return nil, err
		}
	} else if target, err = s.sharedTarget(ctx, folder.ID, in); err != nil {
		return nil, err
	}
	rec := target.Record()

	oldTags, err := s.writes.Tags.ByID(ctx, in.ProjectID, rec.TagIDs)
	if err != nil {
		return nil, err
	}
	subject := project.SecretSubject{Environment: in.Environment, SecretPath: in.SecretPath, SecretName: in.SecretName, SecretTags: slugList(oldTags)}
	if in.Type == models.TypeShared && !gocasl.Can(ability, project.SecretActionEdit, subject) {
		return nil, forbidden("edit")
	}
	tagsToCheck := oldTags
	if in.TagIDs != nil {
		newTags, err := w.Tags.ByID(ctx, in.ProjectID, in.TagIDs)
		if err != nil {
			return nil, err
		}
		if len(newTags) != len(in.TagIDs) {
			return nil, errutil.NotFound("Tag not found. Found %s", joinSlugs(newTags))
		}
		tagsToCheck = newTags
	}
	subject.SecretTags = slugList(tagsToCheck)
	if in.Type == models.TypeShared && !gocasl.Can(ability, project.SecretActionEdit, subject) {
		return nil, forbidden("edit")
	}
	if in.NewSecretName != nil {
		existing, err := s.findShared(ctx, folder.ID, *in.NewSecretName)
		if err != nil {
			return nil, err
		}
		if existing != nil {
			return nil, errutil.BadRequest("Secret with the new name already exists")
		}
		renamed := subject
		renamed.SecretName = *in.NewSecretName
		if !gocasl.Can(ability, project.SecretActionEdit, renamed) {
			return nil, forbidden("edit")
		}
		// TODO(port): secrets-crud — a shared rename rewrites every secret that references the old key
		// (fnUpdateSecretLinkedReferences); until that is ported a rename would leave dangling references.
		return nil, errutil.NotImplemented("Renaming secrets is not available on this server yet")
	}

	change, err := s.encryptChange(ctx, actor, in)
	if err != nil {
		return nil, err
	}
	if err := target.Apply(change); err != nil {
		return nil, err
	}
	var saved *models.Secret
	err = w.Tx.Run(ctx, func(ctx context.Context, secrets store.Store, _ *pgtx.Tx) error {
		// TODO(port): secret-folders-imports (folder commit "Secret Updated")
		saved, err = secrets.Save(ctx, target, versionActor(actor))
		return err
	})
	if err != nil {
		return nil, err
	}
	if saved == nil {
		return nil, errutil.NotFound("Secret with name %s not found", in.SecretName)
	}
	savedRec := saved.Record()
	if err := w.Effects.SecretsChanged(ctx, actor, &Changed{
		Kind: ChangeUpdated, ProjectID: in.ProjectID, Folder: folder, SecretPath: in.SecretPath,
		Secrets: []models.Record{savedRec}, Shared: in.Type == models.TypeShared,
		Reminder: reminderFor(in.ReminderNote, in.ReminderRepeatDays, in.ReminderRecipients),
	}); err != nil {
		return nil, err
	}
	out := &Updated{Secret: savedRec, Tags: tagsToCheck}
	if in.SecretValue != nil {
		out.Value = *in.SecretValue
	}
	if in.SecretComment != nil {
		out.Comment = *in.SecretComment
	}
	if !checker.CanReadSecretValue(in.Environment, in.SecretPath, in.SecretName, subject.SecretTags) {
		out.ValueHidden = true
		out.Value = hiddenSecretValue
	}
	return out, nil
}

func (s *Service) personalTarget(ctx context.Context, actor *auth.Identity, checker *permsecretsvc.SecretAccessChecker, folderID uuid.UUID, in *UpdateInput) (*models.Secret, error) {
	shared, err := s.findShared(ctx, folderID, in.SecretName)
	if err != nil {
		return nil, err
	}
	var sharedTags []string
	if shared != nil {
		if sharedTags, err = s.tagSlugs(ctx, in.ProjectID, shared.Record().TagIDs); err != nil {
			return nil, err
		}
	}
	if !checker.CanDescribeSecret(in.Environment, in.SecretPath, in.SecretName, sharedTags) {
		return nil, forbidden("describeSecret")
	}
	userID := actor.ActorID
	personal, err := s.find(ctx, store.Key{FolderID: folderID, Key: in.SecretName, Type: models.TypePersonal, UserID: &userID})
	if err != nil {
		return nil, err
	}
	if personal == nil {
		return nil, errutil.NotFound("Personal secret with name %s not found", in.SecretName)
	}
	return personal, nil
}

func (s *Service) sharedTarget(ctx context.Context, folderID uuid.UUID, in *UpdateInput) (*models.Secret, error) {
	shared, err := s.findShared(ctx, folderID, in.SecretName)
	if err != nil {
		return nil, err
	}
	if shared == nil {
		return nil, errutil.NotFound("Secret with name %s not found", in.SecretName)
	}
	changesNameOrValue := in.NewSecretName != nil || (in.SecretValue != nil && *in.SecretValue != "")
	if !changesNameOrValue {
		return shared, nil
	}
	id := shared.Record().ID
	honey, err := s.writes.HoneyTokens.IsHoneyToken(ctx, id)
	if err != nil {
		return nil, err
	}
	if honey {
		return nil, errutil.BadRequest("Cannot update honey token secret name or value")
	}
	rotated, err := s.writes.Rotations.IsRotated(ctx, id)
	if err != nil {
		return nil, err
	}
	if rotated {
		return nil, errutil.BadRequest("Cannot update rotated secret name or value")
	}
	return shared, nil
}

func (s *Service) encryptChange(ctx context.Context, actor *auth.Identity, in *UpdateInput) (models.Change, error) {
	change := models.Change{SkipMultilineEncoding: in.SkipMultilineEncoding, TagIDs: in.TagIDs, ReplaceTags: in.TagIDs != nil}
	if in.SecretValue == nil && in.SecretComment == nil {
		return change, nil
	}
	projectCipher, err := s.writes.Ciphers.ProjectCipher(ctx, in.ProjectID)
	if err != nil {
		return change, err
	}
	if in.SecretComment != nil {
		if *in.SecretComment == "" {
			change.ClearComment = true
		} else if change.EncryptedComment, err = projectCipher.Encrypt([]byte(*in.SecretComment)); err != nil {
			return change, errutil.InternalServer("Failed to encrypt secret").WithErrf("encrypt comment: %w", err)
		}
	}
	if in.SecretValue == nil {
		return change, nil
	}
	orgCipher, err := s.writes.Ciphers.OrganizationCipher(ctx, actor.OrgID)
	if err != nil {
		return change, err
	}
	value := []byte(*in.SecretValue)
	if change.EncryptedValue, err = projectCipher.Encrypt(value); err != nil {
		return change, errutil.InternalServer("Failed to encrypt secret").WithErrf("encrypt value: %w", err)
	}
	blind, err := projectCipher.SecretBlindIndex(value)
	if err != nil {
		return change, errutil.InternalServer("Failed to index secret").WithErrf("blind index: %w", err)
	}
	orgBlind, err := orgCipher.SecretBlindIndex(value)
	if err != nil {
		return change, errutil.InternalServer("Failed to index secret").WithErrf("org blind index: %w", err)
	}
	change.ValueBlindIndex, change.OrgValueBlindIndex = &blind, &orgBlind
	return change, nil
}
