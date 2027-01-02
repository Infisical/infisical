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
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// CreateManyInput is a batch of shared raw secrets created in one folder.
type CreateManyInput struct {
	ProjectID   string
	Environment string
	SecretPath  string
	Secrets     []CreateManyItem
}

type CreateManyItem struct {
	SecretName            string
	SecretValue           string
	SecretComment         string
	SkipMultilineEncoding *bool
	TagIDs                []uuid.UUID
	HasMetadata           bool
}

// CreateMany follows secretService.createManySecretsRaw then secretV2BridgeService.createManySecret.
func (s *Service) CreateMany(ctx context.Context, actor *auth.Identity, in *CreateManyInput) ([]Created, error) {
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
	items := dedupeLastWins(in.Secrets)
	for _, item := range items {
		if item.HasMetadata {
			return nil, errutil.NotImplemented("Secret metadata is not available on this server yet")
		}
	}
	folder, err := w.Folders.FindFolder(ctx, in.ProjectID, in.Environment, in.SecretPath)
	if err != nil {
		return nil, err
	}
	if folder == nil {
		return nil, errutil.NotFound("Folder with path '%s' in environment with slug '%s' not found", in.SecretPath, in.Environment).WithName("CreateManySecret")
	}
	var existing []string
	for _, item := range items {
		found, err := s.findShared(ctx, folder.ID, item.SecretName)
		if err != nil {
			return nil, err
		}
		if found != nil {
			existing = append(existing, "'"+found.Record().Key+"'")
		}
	}
	if len(existing) > 0 {
		return nil, errutil.BadRequest("Secret already exists: %s in path '%s' of environment '%s'", strings.Join(existing, ", "), in.SecretPath, in.Environment)
	}
	tagIDs := uniqueTagIDs(items)
	tags, err := w.Tags.ByID(ctx, in.ProjectID, tagIDs)
	if err != nil {
		return nil, err
	}
	if len(tags) != len(tagIDs) {
		return nil, errutil.NotFound("Tag not found. Found %s", joinSlugs(tags))
	}
	slugByID := make(map[uuid.UUID]string, len(tags))
	for _, tag := range tags {
		slugByID[tag.ID] = tag.Slug
	}
	for _, item := range items {
		slugs := make([]string, 0, len(item.TagIDs))
		for _, id := range item.TagIDs {
			slugs = append(slugs, slugByID[id])
		}
		subject := project.SecretSubject{Environment: in.Environment, SecretPath: in.SecretPath, SecretName: item.SecretName, SecretTags: slugs}
		if !gocasl.Can(ability, project.SecretActionCreate, subject) {
			return nil, forbidden("create")
		}
	}

	pending := make([]*models.Secret, 0, len(items))
	for _, item := range items {
		secret, err := s.encryptNew(ctx, actor, &CreateInput{
			ProjectID: in.ProjectID, SecretValue: item.SecretValue, SecretComment: item.SecretComment, Type: models.TypeShared,
			SkipMultilineEncoding: item.SkipMultilineEncoding, TagIDs: item.TagIDs,
		}, item.SecretName, folder.ID, nil)
		if err != nil {
			return nil, err
		}
		pending = append(pending, secret)
	}
	records := make([]models.Record, 0, len(pending))
	err = w.Tx.Run(ctx, func(ctx context.Context, secrets store.Store, _ *pgtx.Tx) error {
		// TODO(port): secret-folders-imports (folder commit "Secret Created")
		records = records[:0]
		for _, secret := range pending {
			created, err := secrets.Create(ctx, secret, versionActor(actor))
			if err != nil {
				return err
			}
			records = append(records, created.Record())
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if err := w.Effects.SecretsChanged(ctx, actor, &Changed{
		Kind: ChangeCreated, ProjectID: in.ProjectID, Folder: folder, SecretPath: in.SecretPath, Secrets: records, Shared: true,
	}); err != nil {
		return nil, err
	}
	out := make([]Created, 0, len(records))
	for i, rec := range records {
		var secretTags []Tag
		for _, id := range items[i].TagIDs {
			secretTags = append(secretTags, Tag{ID: id, Slug: slugByID[id]})
		}
		out = append(out, Created{Secret: rec, Value: items[i].SecretValue, Comment: items[i].SecretComment,
			Environment: in.Environment, SecretPath: in.SecretPath, Tags: secretTags})
	}
	return out, nil
}

// dedupeLastWins keeps the first position of each key with its last value, like a JS Map.
func dedupeLastWins(items []CreateManyItem) []CreateManyItem {
	index := make(map[string]int, len(items))
	out := make([]CreateManyItem, 0, len(items))
	for _, item := range items {
		if i, ok := index[item.SecretName]; ok {
			out[i] = item
			continue
		}
		index[item.SecretName] = len(out)
		out = append(out, item)
	}
	return out
}

func uniqueTagIDs(items []CreateManyItem) []uuid.UUID {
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
