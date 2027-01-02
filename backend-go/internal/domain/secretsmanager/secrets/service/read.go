package service

import (
	"context"
	"sort"

	"github.com/google/uuid"
	"github.com/infisical/gocasl"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	permsecretsvc "github.com/infisical/api/internal/platform/permission/secretmanager"
)

// Permission resolves the actor's project ability; the service runs the secret checks on it.
type Permission interface {
	SecretAbility(ctx context.Context, actor *auth.Identity, projectID string) (*gocasl.Ability, error)
}

// PersonalOverrides decides how a personal override and its shared secret appear in a list.
type PersonalOverrides int

const (
	// PersonalOverridesIncludeAll returns both the shared secret and the override (v3 routes).
	PersonalOverridesIncludeAll PersonalOverrides = iota
	// PersonalOverridesNeverInclude returns shared secrets only.
	PersonalOverridesNeverInclude
	// PersonalOverridesPriority returns the override in place of its shared secret.
	PersonalOverridesPriority
)

const hiddenSecretValue = "<hidden-by-infisical>"

// ListInput is what the list routes ask for.
type ListInput struct {
	ProjectID              string
	Environment            string
	SecretPath             string
	Recursive              bool
	ViewSecretValue        bool
	ExpandSecretReferences bool
	IncludeImports         bool
	PersonalOverrides      PersonalOverrides
	TagSlugs               []string
	MetadataFilter         []MetadataFilter
}

// List returns the secrets of a folder the actor may describe, with imports resolved and references expanded.
func (s *Service) List(ctx context.Context, actor *auth.Identity, in *ListInput) (*ListSecretsResult, error) {
	ability, err := s.permission.SecretAbility(ctx, actor, in.ProjectID)
	if err != nil {
		return nil, err
	}
	checker := permsecretsvc.NewSecretAccessChecker(ability)
	userID := personalOwner(actor)

	result, err := s.ListSecrets(ctx, &ListSecretsOpts{
		ProjectID: in.ProjectID, Environment: in.Environment, SecretPath: in.SecretPath, UserID: userID,
		Recursive: in.Recursive, TagSlugs: in.TagSlugs, MetadataFilter: in.MetadataFilter,
	})
	if err != nil {
		return nil, err
	}

	if in.ExpandSecretReferences {
		all := result.AllSecrets()
		pool := make([]*ProcessedSecret, 0, len(all))
		for _, sec := range all {
			if checker.CanReadSecretValue(sec.Environment, sec.SecretPath, sec.Secret.Key, sec.Secret.TagSlugs()) {
				pool = append(pool, sec)
			}
		}
		if err := s.expand(ctx, checker, pool, in.ProjectID, AbsoluteFetchOpts{ProjectID: in.ProjectID, FolderLookup: result.FolderLookup, CipherPair: result.CipherPair, UserID: userID}); err != nil {
			return nil, err
		}
	}

	result.DirectSecrets = filterByPermission(result.DirectSecrets, checker, in)
	result.ImportedSecrets = filterByPermission(result.ImportedSecrets, checker, in)
	result.DirectSecrets = applyPersonalOverrides(result.DirectSecrets, in.PersonalOverrides)
	result.ImportedSecrets = applyPersonalOverrides(result.ImportedSecrets, in.PersonalOverrides)
	if !in.IncludeImports {
		result.Imports = nil
		result.ImportedSecrets = nil
	}
	return result, nil
}

// GetInput is what the get-by-name routes ask for.
type GetInput struct {
	ProjectID              string
	Environment            string
	SecretPath             string
	SecretName             string
	Type                   string
	ViewSecretValue        bool
	ExpandSecretReferences bool
	IncludeImports         bool
}

// GetByName returns one secret of a folder, falling back to imported folders when asked to.
func (s *Service) GetByName(ctx context.Context, actor *auth.Identity, in *GetInput) (*ProcessedSecret, error) {
	ability, err := s.permission.SecretAbility(ctx, actor, in.ProjectID)
	if err != nil {
		return nil, err
	}
	checker := permsecretsvc.NewSecretAccessChecker(ability)
	userID := personalOwner(actor)
	secretType := in.Type
	if actor.Actor != auth.ActorTypeUser {
		secretType = string(TypeShared)
	}

	result, err := s.GetSecretByName(ctx, &GetSecretByNameOpts{
		ProjectID: in.ProjectID, Environment: in.Environment, SecretPath: in.SecretPath, SecretName: in.SecretName,
		SecretType: secretType, UserID: userID, IncludeImports: in.IncludeImports,
	})
	if err != nil {
		return nil, err
	}
	secret := result.Secret
	tags := secret.Secret.TagSlugs()
	if !checker.CanDescribeSecret(secret.Environment, secret.SecretPath, secret.Secret.Key, tags) {
		return nil, errutil.Forbidden("Permission denied to access this secret")
	}
	canRead := checker.CanReadSecretValue(secret.Environment, secret.SecretPath, secret.Secret.Key, tags)
	if in.ViewSecretValue && !canRead {
		return nil, errutil.Forbidden("Read value denied")
	}
	if !in.ViewSecretValue || !canRead {
		secret.ValueHidden = true
		secret.Value = hiddenSecretValue
	}
	if !in.ExpandSecretReferences || secret.ValueHidden || secret.RawValue == "" {
		return secret, nil
	}

	pool, err := s.expansionContext(ctx, checker, in.ProjectID, result, userID)
	if err != nil {
		return nil, err
	}
	if err := s.expand(ctx, checker, append([]*ProcessedSecret{secret}, pool...), in.ProjectID, AbsoluteFetchOpts{ProjectID: in.ProjectID, FolderLookup: result.FolderLookup, CipherPair: result.CipherPair, UserID: userID}); err != nil {
		return nil, err
	}
	return secret, nil
}

// expansionContext loads the secrets a single secret's local references can resolve against: its folder and the
// folders it imports, limited to those the actor may read.
func (s *Service) expansionContext(ctx context.Context, checker *permsecretsvc.SecretAccessChecker, projectID string, result *GetSecretByNameResult, userID *uuid.UUID) ([]*ProcessedSecret, error) {
	imports := result.Imports
	if len(imports) == 0 {
		lookup, err := s.LoadProjectImports(ctx, projectID)
		if err != nil {
			return nil, err
		}
		imports = lookup.ResolveChain(result.FolderID, func(envID uuid.UUID, path string) (uuid.UUID, bool) {
			node, ok := result.FolderLookup.GetByPath(envID, path)
			if !ok {
				return uuid.Nil, false
			}
			return node.ID, true
		})
	}
	folderIDs := []uuid.UUID{result.FolderID}
	for _, imp := range imports {
		folderIDs = append(folderIDs, imp.FolderID)
	}
	rows, err := s.FindByFolderIds(ctx, folderIDs, userID, nil)
	if err != nil {
		return nil, err
	}
	pool := make([]*ProcessedSecret, 0, len(rows))
	for i := range rows {
		sec := &rows[i]
		if sec.ID == result.Secret.Secret.ID {
			continue
		}
		env, path := result.Secret.Environment, result.Secret.SecretPath
		if sec.FolderID != result.FolderID {
			for _, imp := range imports {
				if imp.FolderID == sec.FolderID {
					env, _ = result.FolderLookup.GetEnvSlug(imp.EnvID)
					path = imp.Path
					break
				}
			}
		}
		if !checker.CanReadSecretValue(env, path, sec.Key, sec.TagSlugs()) {
			continue
		}
		raw, display, comment, metadata, _ := DecryptSecretFields(sec, result.CipherPair, false)
		pool = append(pool, &ProcessedSecret{
			Secret: sec, SecretPath: path, Environment: env, RawValue: raw, Value: display, Comment: comment, Metadata: metadata,
		})
	}
	return pool, nil
}

func (s *Service) expand(ctx context.Context, checker *permsecretsvc.SecretAccessChecker, pool []*ProcessedSecret, projectID string, fetch AbsoluteFetchOpts) error {
	expander := NewSecretExpander(pool, ExpandOpts{
		CanAccessAbsolute: func(ref AbsoluteSecretRef, tags []string) bool {
			return checker.CanReadSecretValue(ref.Env, ref.Path, ref.Key, tags)
		},
		FetchAbsoluteSecrets: func(refs []AbsoluteSecretRef) []*ProcessedSecret {
			return s.FetchAbsoluteSecrets(ctx, refs, fetch)
		},
	})
	expander.Expand()
	if expander.HasDeniedRefs() {
		return errutil.Forbidden("Permission denied for secret reference expansion").WithErrf("project=%s denied refs: %v", projectID, expander.DeniedRefs())
	}
	return nil
}

func filterByPermission(secrets []ProcessedSecret, checker *permsecretsvc.SecretAccessChecker, in *ListInput) []ProcessedSecret {
	filtered := make([]ProcessedSecret, 0, len(secrets))
	for i := range secrets {
		sec := &secrets[i]
		tags := sec.Secret.TagSlugs()
		if !checker.CanDescribeSecret(sec.Environment, sec.SecretPath, sec.Secret.Key, tags) {
			continue
		}
		canRead := checker.CanReadSecretValue(sec.Environment, sec.SecretPath, sec.Secret.Key, tags)
		if in.Recursive && in.ViewSecretValue && sec.SecretPath != in.SecretPath && !canRead {
			continue
		}
		if !in.ViewSecretValue || !canRead {
			sec.ValueHidden = true
			sec.Value = hiddenSecretValue
		}
		filtered = append(filtered, *sec)
	}
	return filtered
}

func applyPersonalOverrides(secrets []ProcessedSecret, behavior PersonalOverrides) []ProcessedSecret {
	switch behavior {
	case PersonalOverridesIncludeAll:
		return secrets
	case PersonalOverridesNeverInclude:
		filtered := make([]ProcessedSecret, 0, len(secrets))
		for i := range secrets {
			if secrets[i].Secret.Type == string(TypeShared) {
				filtered = append(filtered, secrets[i])
			}
		}
		return filtered
	case PersonalOverridesPriority:
		byKey := make(map[string]*ProcessedSecret, len(secrets))
		for i := range secrets {
			sec := &secrets[i]
			key := sec.Secret.Key + "-" + sec.Secret.FolderID.String()
			if existing, ok := byKey[key]; !ok || (sec.Secret.Type == string(TypePersonal) && existing.Secret.Type != string(TypePersonal)) {
				byKey[key] = sec
			}
		}
		filtered := make([]ProcessedSecret, 0, len(byKey))
		for _, sec := range byKey {
			filtered = append(filtered, *sec)
		}
		sort.Slice(filtered, func(i, j int) bool { return filtered[i].Secret.Key < filtered[j].Secret.Key })
		return filtered
	}
	return secrets
}

// personalOwner is the user whose personal overrides a request can see; only users own overrides.
func personalOwner(actor *auth.Identity) *uuid.UUID {
	if actor.Actor == auth.ActorTypeUser {
		id := actor.ActorID
		return &id
	}
	return nil
}
