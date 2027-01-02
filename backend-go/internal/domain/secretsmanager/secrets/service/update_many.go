package service

import (
	"context"
	"strings"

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

// UpdateMode decides what a batch update does with keys that do not exist yet.
type UpdateMode string

const (
	UpdateModeFailOnNotFound UpdateMode = "failOnNotFound"
	UpdateModeUpsert         UpdateMode = "upsert"
	UpdateModeIgnore         UpdateMode = "ignore"
)

type UpdateManyInput struct {
	ProjectID   string
	Environment string
	SecretPath  string
	Mode        UpdateMode
	Secrets     []UpdateManyItem
}

// UpdateManyItem is one shared secret of a batch; nil fields are left unchanged.
type UpdateManyItem struct {
	SecretName            string
	SecretPath            *string
	SecretValue           *string
	SecretComment         *string
	SkipMultilineEncoding *bool
	NewSecretName         *string
	TagIDs                []uuid.UUID
	HasMetadata           bool
}

// UpdatedMany is a secret written by a batch update; Secret.Version == 1 means upsert created it.
type UpdatedMany struct {
	Secret      models.Record
	SecretPath  string
	Value       string
	Comment     string
	ValueHidden bool
	Tags        []Tag
}

type pathBatch struct {
	path    string
	folder  *Folder
	updates []*models.Secret
	creates []*models.Secret
}

// UpdateMany follows secretService.updateManySecretsRaw then secretV2BridgeService.updateManySecret.
func (s *Service) UpdateMany(ctx context.Context, actor *auth.Identity, in *UpdateManyInput) ([]UpdatedMany, error) {
	if s.writes == nil {
		return nil, errutil.NotImplemented("Secret writes are not available on this server yet")
	}
	w := s.writes
	paths, itemsByPath := groupByPath(in)
	for _, path := range paths {
		applies, err := w.Approvals.PolicyApplies(ctx, actor, in.ProjectID, in.Environment, path)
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
	for _, item := range in.Secrets {
		if item.HasMetadata {
			return nil, errutil.NotImplemented("Secret metadata is not available on this server yet")
		}
	}
	projectCipher, err := w.Ciphers.ProjectCipher(ctx, in.ProjectID)
	if err != nil {
		return nil, err
	}
	orgCipher, err := w.Ciphers.OrganizationCipher(ctx, actor.OrgID)
	if err != nil {
		return nil, err
	}

	batches := make([]*pathBatch, 0, len(paths))
	for _, path := range paths {
		batch, err := s.prepareUpdateBatch(ctx, actor, ability, projectCipher, orgCipher, in, path, itemsByPath[path])
		if err != nil {
			return nil, err
		}
		batches = append(batches, batch)
	}

	type written struct {
		rec  models.Record
		path string
	}
	var rows []written
	err = w.Tx.Run(ctx, func(ctx context.Context, secrets store.Store, _ *pgtx.Tx) error {
		// TODO(port): secret-folders-imports (folder commits for batch updates)
		rows = rows[:0]
		for _, batch := range batches {
			for _, secret := range batch.updates {
				saved, err := secrets.Save(ctx, secret, versionActor(actor))
				if err != nil {
					return err
				}
				if saved == nil {
					return errutil.NotFound("Secret with name %s not found", secret.Record().Key)
				}
				rows = append(rows, written{rec: saved.Record(), path: batch.path})
			}
			for _, secret := range batch.creates {
				created, err := secrets.Create(ctx, secret, versionActor(actor))
				if err != nil {
					return err
				}
				rows = append(rows, written{rec: created.Record(), path: batch.path})
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}

	all := make([]models.Record, 0, len(rows))
	for _, row := range rows {
		all = append(all, row.rec)
	}
	for _, batch := range batches {
		// TS lists every updated key, from all paths, in each folder's event.
		if err := w.Effects.SecretsChanged(ctx, actor, &Changed{
			Kind: ChangeUpdated, ProjectID: in.ProjectID, Folder: batch.folder, SecretPath: batch.path, Secrets: all, Shared: true,
		}); err != nil {
			return nil, err
		}
	}

	checker := permsecretsvc.NewSecretAccessChecker(ability)
	out := make([]UpdatedMany, 0, len(rows))
	for _, row := range rows {
		tags, err := w.Tags.ByID(ctx, in.ProjectID, row.rec.TagIDs)
		if err != nil {
			return nil, err
		}
		value, err := decryptOrEmpty(projectCipher, row.rec.EncryptedValue)
		if err != nil {
			return nil, err
		}
		comment, err := decryptOrEmpty(projectCipher, row.rec.EncryptedComment)
		if err != nil {
			return nil, err
		}
		item := UpdatedMany{Secret: row.rec, SecretPath: row.path, Value: value, Comment: comment, Tags: tags}
		if !checker.CanReadSecretValue(in.Environment, row.path, row.rec.Key, slugList(tags)) {
			item.ValueHidden, item.Value = true, hiddenSecretValue
		}
		out = append(out, item)
	}
	return out, nil
}

func (s *Service) prepareUpdateBatch(ctx context.Context, actor *auth.Identity, ability *gocasl.Ability,
	projectCipher, orgCipher Cipher, in *UpdateManyInput, path string, items []UpdateManyItem,
) (*pathBatch, error) {
	w := s.writes
	folder, err := w.Folders.FindFolder(ctx, in.ProjectID, in.Environment, path)
	if err != nil {
		return nil, err
	}
	if folder == nil {
		return nil, errutil.NotFound("Folder with path '%s' in environment '%s' not found", path, in.Environment)
	}
	batch := &pathBatch{path: path, folder: folder}
	existing := make(map[string]*models.Secret, len(items))
	var missing []string
	for _, item := range items {
		found, err := s.findShared(ctx, folder.ID, item.SecretName)
		if err != nil {
			return nil, err
		}
		if found == nil {
			missing = append(missing, item.SecretName)
			continue
		}
		existing[item.SecretName] = found
	}
	if len(missing) > 0 && in.Mode == UpdateModeFailOnNotFound {
		return nil, errutil.NotFound("Secret does not exist: %s in path %s", strings.Join(missing, ", "), path)
	}

	toUpdate := make([]UpdateManyItem, 0, len(existing))
	var toCreate []UpdateManyItem
	for _, item := range items {
		found := existing[item.SecretName]
		if found == nil {
			if in.Mode == UpdateModeUpsert {
				toCreate = append(toCreate, item)
			}
			continue
		}
		rec := found.Record()
		rowTags, err := s.tagSlugs(ctx, in.ProjectID, rec.TagIDs)
		if err != nil {
			return nil, err
		}
		if !gocasl.Can(ability, project.SecretActionEdit, project.SecretSubject{Environment: in.Environment, SecretPath: path, SecretName: rec.Key, SecretTags: rowTags}) {
			return nil, forbidden("edit")
		}
		guarded, err := s.isGuarded(ctx, rec.ID)
		if err != nil {
			return nil, err
		}
		if guarded {
			item.NewSecretName, item.SecretValue = nil, nil
		}
		toUpdate = append(toUpdate, item)
	}

	tagIDs := uniqueUpdateTagIDs(append(append([]UpdateManyItem{}, toUpdate...), toCreate...))
	tags, err := w.Tags.ByID(ctx, in.ProjectID, tagIDs)
	if err != nil {
		return nil, err
	}
	if len(tags) != len(tagIDs) {
		return nil, errutil.NotFound("Tag not found")
	}
	slugByID := make(map[uuid.UUID]string, len(tags))
	for _, tag := range tags {
		slugByID[tag.ID] = tag.Slug
	}
	inputSlugs := func(ids []uuid.UUID) []string {
		slugs := make([]string, 0, len(ids))
		for _, id := range ids {
			slugs = append(slugs, slugByID[id])
		}
		return slugs
	}
	for _, item := range toCreate {
		if !gocasl.Can(ability, project.SecretActionCreate, project.SecretSubject{Environment: in.Environment, SecretPath: path, SecretName: item.SecretName, SecretTags: inputSlugs(item.TagIDs)}) {
			return nil, forbidden("create")
		}
	}
	for _, item := range toUpdate {
		if !gocasl.Can(ability, project.SecretActionEdit, project.SecretSubject{Environment: in.Environment, SecretPath: path, SecretName: item.SecretName, SecretTags: inputSlugs(item.TagIDs)}) {
			return nil, forbidden("edit")
		}
	}
	var renamed, taken []string
	for _, item := range toUpdate {
		if item.NewSecretName == nil {
			continue
		}
		renamed = append(renamed, *item.NewSecretName)
		found, err := s.findShared(ctx, folder.ID, *item.NewSecretName)
		if err != nil {
			return nil, err
		}
		if found != nil {
			taken = append(taken, *item.NewSecretName)
		}
	}
	if len(taken) > 0 {
		return nil, errutil.BadRequest("Secret with new name already exists: %s", strings.Join(taken, ","))
	}
	if len(renamed) > 0 {
		// TODO(port): secrets-crud — renames rewrite every referencing secret (fnUpdateSecretLinkedReferences).
		return nil, errutil.NotImplemented("Renaming secrets is not available on this server yet")
	}

	for _, item := range toUpdate {
		secret := existing[item.SecretName]
		change, err := updateChange(projectCipher, orgCipher, item)
		if err != nil {
			return nil, err
		}
		if err := secret.Apply(change); err != nil {
			return nil, err
		}
		batch.updates = append(batch.updates, secret)
	}
	for _, item := range toCreate {
		value, comment := "", ""
		if item.SecretValue != nil {
			value = *item.SecretValue
		}
		if item.SecretComment != nil {
			comment = *item.SecretComment
		}
		secret, err := s.encryptNew(ctx, actor, &CreateInput{
			ProjectID: in.ProjectID, SecretValue: value, SecretComment: comment, Type: models.TypeShared,
			SkipMultilineEncoding: item.SkipMultilineEncoding, TagIDs: item.TagIDs,
		}, item.SecretName, folder.ID, nil)
		if err != nil {
			return nil, err
		}
		batch.creates = append(batch.creates, secret)
	}
	return batch, nil
}

// isGuarded reports honey-token and rotated secrets, whose name and value a batch update silently keeps.
func (s *Service) isGuarded(ctx context.Context, id uuid.UUID) (bool, error) {
	honey, err := s.writes.HoneyTokens.IsHoneyToken(ctx, id)
	if err != nil || honey {
		return honey, err
	}
	return s.writes.Rotations.IsRotated(ctx, id)
}

func updateChange(projectCipher, orgCipher Cipher, item UpdateManyItem) (models.Change, error) {
	change := models.Change{SkipMultilineEncoding: item.SkipMultilineEncoding, TagIDs: item.TagIDs, ReplaceTags: item.TagIDs != nil}
	var err error
	if item.SecretComment != nil {
		if *item.SecretComment == "" {
			change.ClearComment = true
		} else if change.EncryptedComment, err = projectCipher.Encrypt([]byte(*item.SecretComment)); err != nil {
			return change, errutil.InternalServer("Failed to encrypt secret").WithErrf("encrypt comment: %w", err)
		}
	}
	if item.SecretValue == nil {
		return change, nil
	}
	if change.EncryptedValue, err = projectCipher.Encrypt([]byte(*item.SecretValue)); err != nil {
		return change, errutil.InternalServer("Failed to encrypt secret").WithErrf("encrypt value: %w", err)
	}
	blind, err := projectCipher.SecretBlindIndex([]byte(*item.SecretValue))
	if err != nil {
		return change, errutil.InternalServer("Failed to index secret").WithErrf("blind index: %w", err)
	}
	orgBlind, err := orgCipher.SecretBlindIndex([]byte(*item.SecretValue))
	if err != nil {
		return change, errutil.InternalServer("Failed to index secret").WithErrf("org blind index: %w", err)
	}
	change.ValueBlindIndex, change.OrgValueBlindIndex = &blind, &orgBlind
	return change, nil
}

func decryptOrEmpty(c Cipher, blob []byte) (string, error) {
	if len(blob) == 0 {
		return "", nil
	}
	plain, err := c.Decrypt(blob)
	if err != nil {
		return "", errutil.InternalServer("Failed to decrypt secret").WithErrf("decrypt: %w", err)
	}
	return string(plain), nil
}

// groupByPath groups items by their own path (else the body path) and keeps the last item per key, like TS.
func groupByPath(in *UpdateManyInput) ([]string, map[string][]UpdateManyItem) {
	var paths []string
	byPath := make(map[string][]UpdateManyItem)
	index := make(map[string]map[string]int)
	for _, item := range in.Secrets {
		path := in.SecretPath
		if item.SecretPath != nil && *item.SecretPath != "" {
			path = *item.SecretPath
		}
		if _, ok := byPath[path]; !ok {
			paths = append(paths, path)
			byPath[path] = nil
			index[path] = make(map[string]int)
		}
		if i, ok := index[path][item.SecretName]; ok {
			byPath[path][i] = item
			continue
		}
		index[path][item.SecretName] = len(byPath[path])
		byPath[path] = append(byPath[path], item)
	}
	return paths, byPath
}

func uniqueUpdateTagIDs(items []UpdateManyItem) []uuid.UUID {
	seen := make(map[uuid.UUID]bool)
	var out []uuid.UUID
	for _, item := range items {
		for _, id := range item.TagIDs {
			if !seen[id] {
				seen[id] = true
				out = append(out, id)
			}
		}
	}
	return out
}
