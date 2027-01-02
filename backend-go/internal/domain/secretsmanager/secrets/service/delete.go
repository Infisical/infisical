package service

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secrets/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secrets/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/project"
	permsecretsvc "github.com/infisical/api/internal/platform/permission/secretmanager"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/gocasl"
)

// DeleteInput is a single raw secret delete.
type DeleteInput struct {
	ProjectID   string
	Environment string
	SecretPath  string
	SecretName  string
	Type        models.Type
}

// Deleted is the removed secret, decrypted, with its value masked when the actor cannot read it.
type Deleted struct {
	Secret      models.Record
	Value       string
	Comment     string
	ValueHidden bool
}

// Delete follows secretService.deleteSecretRaw then secretV2BridgeService.deleteSecret, in the same check order.
func (s *Service) Delete(ctx context.Context, actor *auth.Identity, in *DeleteInput) (*Deleted, error) {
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
	folder, err := w.Folders.FindFolder(ctx, in.ProjectID, in.Environment, in.SecretPath)
	if err != nil {
		return nil, err
	}
	if folder == nil {
		return nil, errutil.NotFound("Folder with path '%s' in environment with slug '%s' not found", in.SecretPath, in.Environment).WithName("DeleteSecret")
	}
	if in.Type == models.TypePersonal && actor.Actor != auth.ActorTypeUser {
		return nil, errutil.BadRequest("Must be user to delete personal secret")
	}
	key := store.Key{FolderID: folder.ID, Key: in.SecretName, Type: in.Type}
	if in.Type == models.TypePersonal {
		id := actor.ActorID
		key.UserID = &id
	}
	target, err := s.find(ctx, key)
	if err != nil {
		return nil, err
	}
	if target == nil {
		return nil, errutil.NotFound("Secret not found")
	}
	rec := target.Record()
	checker := permsecretsvc.NewSecretAccessChecker(ability)
	var tagSlugs []string
	if in.Type == models.TypeShared {
		honey, err := w.HoneyTokens.IsHoneyToken(ctx, rec.ID)
		if err != nil {
			return nil, err
		}
		if honey {
			return nil, errutil.BadRequest("Cannot delete honey token secrets")
		}
		if tagSlugs, err = s.tagSlugs(ctx, in.ProjectID, rec.TagIDs); err != nil {
			return nil, err
		}
		subject := project.SecretSubject{Environment: in.Environment, SecretPath: in.SecretPath, SecretName: rec.Key, SecretTags: tagSlugs}
		if !gocasl.Can(ability, project.SecretActionDelete, subject) {
			return nil, forbidden("delete")
		}
	} else {
		shared, err := s.findShared(ctx, folder.ID, in.SecretName)
		if err != nil {
			return nil, err
		}
		if shared != nil {
			if tagSlugs, err = s.tagSlugs(ctx, in.ProjectID, shared.Record().TagIDs); err != nil {
				return nil, err
			}
		}
		if !checker.CanDescribeSecret(in.Environment, in.SecretPath, in.SecretName, tagSlugs) {
			return nil, forbidden("describeSecret")
		}
		if tagSlugs, err = s.tagSlugs(ctx, in.ProjectID, rec.TagIDs); err != nil {
			return nil, err
		}
	}

	var deleted []*models.Secret
	err = w.Tx.Run(ctx, func(ctx context.Context, secrets store.Store, _ *pgtx.Tx) error {
		// TODO(port): secret-folders-imports (folder commit "Secret Deleted" for shared secrets)
		deleted, err = secrets.Delete(ctx, key)
		return err
	})
	if err != nil {
		return nil, err
	}
	var removed *models.Secret
	for _, d := range deleted {
		if d.Record().ID == rec.ID {
			removed = d
		}
	}
	if removed == nil {
		return nil, errutil.NotFound("Secret not found")
	}
	removedRec := removed.Record()
	if err := w.Effects.SecretsChanged(ctx, actor, &Changed{
		Kind: ChangeDeleted, ProjectID: in.ProjectID, Folder: folder, SecretPath: in.SecretPath,
		Secrets: []models.Record{removedRec}, Shared: in.Type == models.TypeShared,
	}); err != nil {
		return nil, err
	}
	value, comment, err := s.decryptRecord(ctx, in.ProjectID, removedRec)
	if err != nil {
		return nil, err
	}
	out := &Deleted{Secret: removedRec, Value: value, Comment: comment}
	if !checker.CanReadSecretValue(in.Environment, in.SecretPath, rec.Key, tagSlugs) {
		out.ValueHidden = true
		out.Value = hiddenSecretValue
	}
	return out, nil
}

func (s *Service) find(ctx context.Context, key store.Key) (*models.Secret, error) {
	var found *models.Secret
	err := s.writes.Tx.Run(ctx, func(ctx context.Context, secrets store.Store, _ *pgtx.Tx) error {
		var err error
		found, err = secrets.Find(ctx, key)
		return err
	})
	return found, err
}

func (s *Service) tagSlugs(ctx context.Context, projectID string, ids []uuid.UUID) ([]string, error) {
	tags, err := s.writes.Tags.ByID(ctx, projectID, ids)
	if err != nil {
		return nil, err
	}
	return slugList(tags), nil
}

func (s *Service) decryptRecord(ctx context.Context, projectID string, rec models.Record) (value, comment string, err error) {
	cipher, err := s.writes.Ciphers.ProjectCipher(ctx, projectID)
	if err != nil {
		return "", "", err
	}
	if len(rec.EncryptedValue) > 0 {
		plain, err := cipher.Decrypt(rec.EncryptedValue)
		if err != nil {
			return "", "", errutil.InternalServer("Failed to decrypt secret").WithErrf("decrypt value: %w", err)
		}
		value = string(plain)
	}
	if len(rec.EncryptedComment) > 0 {
		plain, err := cipher.Decrypt(rec.EncryptedComment)
		if err != nil {
			return "", "", errutil.InternalServer("Failed to decrypt secret").WithErrf("decrypt comment: %w", err)
		}
		comment = string(plain)
	}
	return value, comment, nil
}
