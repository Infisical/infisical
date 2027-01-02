package service

import (
	"context"
	"strings"

	"github.com/infisical/gocasl"

	"github.com/infisical/api/internal/domain/secretsmanager/secrets/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secrets/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/project"
	permsecretsvc "github.com/infisical/api/internal/platform/permission/secretmanager"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type DeleteManyInput struct {
	ProjectID   string
	Environment string
	SecretPath  string
	Secrets     []DeleteManyItem
}

type DeleteManyItem struct {
	SecretName string
	Type       models.Type
}

// DeleteMany follows secretService.deleteManySecretsRaw then secretV2BridgeService.deleteManySecret.
func (s *Service) DeleteMany(ctx context.Context, actor *auth.Identity, in *DeleteManyInput) ([]Deleted, error) {
	if s.writes == nil {
		return nil, errutil.NotImplemented("Secret writes are not available on this server yet")
	}
	w := s.writes
	applies, err := w.Approvals.PolicyApplies(ctx, actor, in.ProjectID, in.Environment, in.SecretPath)
	if err != nil {
		return nil, err
	}
	if applies {
		// TODO(port): secret-approvals-sharing
		return nil, errutil.NotImplemented("Secret changes that need approval are not available on this server yet")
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
		return nil, errutil.NotFound("Folder with path '%s' in environment with slug '%s' not found", in.SecretPath, in.Environment).WithName("DeleteManySecret")
	}

	shared := make(map[string]*models.Secret)
	var missing, repeated []string
	seen := make(map[string]int)
	for _, item := range in.Secrets {
		seen[item.SecretName]++
		if seen[item.SecretName] == 2 {
			repeated = append(repeated, item.SecretName)
		}
		if seen[item.SecretName] > 1 {
			continue
		}
		found, err := s.findShared(ctx, folder.ID, item.SecretName)
		if err != nil {
			return nil, err
		}
		if found == nil {
			missing = append(missing, item.SecretName)
			continue
		}
		shared[item.SecretName] = found
	}
	if len(missing) > 0 {
		return nil, errutil.NotFound("One or more secrets does not exist: %s", strings.Join(missing, ", "))
	}
	if len(repeated) > 0 {
		return nil, errutil.BadRequest("Each secret can only be deleted once per request: %s", strings.Join(repeated, ", "))
	}

	tagsByKey := make(map[string][]string, len(shared))
	var honey []string
	for _, item := range in.Secrets {
		rec := shared[item.SecretName].Record()
		slugs, err := s.tagSlugs(ctx, in.ProjectID, rec.TagIDs)
		if err != nil {
			return nil, err
		}
		tagsByKey[rec.Key] = slugs
		if !gocasl.Can(ability, project.SecretActionDelete, project.SecretSubject{Environment: in.Environment, SecretPath: in.SecretPath, SecretName: rec.Key, SecretTags: slugs}) {
			return nil, forbidden("delete")
		}
	}
	for _, item := range in.Secrets {
		isHoney, err := w.HoneyTokens.IsHoneyToken(ctx, shared[item.SecretName].Record().ID)
		if err != nil {
			return nil, err
		}
		if isHoney {
			honey = append(honey, item.SecretName)
		}
	}
	if len(honey) > 0 {
		return nil, errutil.BadRequest("Cannot delete honey token secrets: %s", strings.Join(honey, ", "))
	}

	var removed []models.Record
	err = w.Tx.Run(ctx, func(ctx context.Context, secrets store.Store, _ *pgtx.Tx) error {
		// TODO(port): secret-folders-imports (folder commit "Secret Deleted")
		removed = removed[:0]
		for _, item := range in.Secrets {
			key := store.Key{FolderID: folder.ID, Key: item.SecretName, Type: item.Type}
			if item.Type == models.TypePersonal {
				userID := actor.ActorID
				key.UserID = &userID
			}
			deleted, err := secrets.Delete(ctx, key)
			if err != nil {
				return err
			}
			for _, d := range deleted {
				if d.Record().Type == item.Type {
					removed = append(removed, d.Record())
				}
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if err := w.Effects.SecretsChanged(ctx, actor, &Changed{
		Kind: ChangeDeleted, ProjectID: in.ProjectID, Folder: folder, SecretPath: in.SecretPath, Secrets: removed, Shared: true,
	}); err != nil {
		return nil, err
	}

	checker := permsecretsvc.NewSecretAccessChecker(ability)
	out := make([]Deleted, 0, len(removed))
	for _, rec := range removed {
		value, comment, err := s.decryptRecord(ctx, in.ProjectID, rec)
		if err != nil {
			return nil, err
		}
		d := Deleted{Secret: rec, Value: value, Comment: comment}
		if !checker.CanReadSecretValue(in.Environment, in.SecretPath, rec.Key, tagsByKey[rec.Key]) {
			d.ValueHidden, d.Value = true, hiddenSecretValue
		}
		out = append(out, d)
	}
	return out, nil
}
