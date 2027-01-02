// Package service manages secret validation rules: the constraints a project sets on the secrets
// written at a path, and on the passwords dynamic secrets and rotations generate there.
package service

import (
	"context"
	"errors"
	"fmt"
	"log/slog"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretvalidationrule/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretvalidationrule/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type Action string

const (
	ActionRead   Action = "read"
	ActionCreate Action = "create"
	ActionEdit   Action = "edit"
	ActionDelete Action = "delete"
)

// Permissions resolves the actor's permission in a project. Resolving fails when the actor cannot
// reach the project at all; the returned checker refuses an action the actor lacks.
type Permissions interface {
	Resolve(ctx context.Context, actor *auth.Identity, projectID string) (Checker, error)
}

type Checker interface {
	Assert(action Action) error
}

// Environments looks up a project environment by slug; nil when the project has none by that slug.
type Environments interface {
	FindIDBySlug(ctx context.Context, projectID, slug string) (*uuid.UUID, error)
}

type Projects interface {
	BlindIndexEnabled(ctx context.Context, projectID string) (bool, error)
}

// Cipher encrypts with the project's secret-manager data key.
type Cipher interface {
	Encrypt(ctx context.Context, projectID string, plain []byte) ([]byte, error)
	Decrypt(ctx context.Context, projectID string, cipherText []byte) ([]byte, error)
}

// Limits is the plan's cap on rules per environment.
type Limits interface {
	RulesPerEnvironmentCapped(ctx context.Context, orgID string) bool
	AssertRulesPerEnvironment(ctx context.Context, orgID string, used int, describe func(max int) string) error
}

type Deps struct {
	Rules        store.Store
	Permissions  Permissions
	Environments Environments
	Projects     Projects
	Cipher       Cipher
	Limits       Limits
}

type Service struct {
	deps   *Deps
	logger *slog.Logger
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{deps: deps, logger: logger}
}

type CreateInput struct {
	Type        models.Type
	Name        string
	ProjectID   string
	Description *string
	Environment *string
	SecretPath  string
	IsActive    bool
	Config      models.Config
}

// ConstraintsPatch replaces a target's constraints when Set, clearing them when Value is nil.
type ConstraintsPatch struct {
	Set   bool
	Value *models.Constraints
}

// UpdateInput changes the fields that are set. Description and Environment are set to nil to clear them.
type UpdateInput struct {
	RuleID      uuid.UUID
	Type        models.Type
	Name        *string
	Description **string
	Environment **string
	SecretPath  *string
	IsActive    *bool
	Key         ConstraintsPatch
	Value       ConstraintsPatch
	Password    ConstraintsPatch
	Providers   []models.Provider
}

func (s *Service) List(ctx context.Context, actor *auth.Identity, projectID string, kind *models.Type) ([]models.OpenRule, error) {
	checker, err := s.deps.Permissions.Resolve(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	if err := checker.Assert(ActionRead); err != nil {
		return nil, err
	}
	rules, err := s.deps.Rules.List(ctx, store.Filter{ProjectID: projectID, Type: kind})
	if err != nil {
		return nil, err
	}
	return s.open(ctx, projectID, rules)
}

func (s *Service) Get(ctx context.Context, actor *auth.Identity, kind models.Type, ruleID uuid.UUID) (*models.OpenRule, error) {
	rule, err := s.findAllowed(ctx, actor, kind, ruleID, ActionRead)
	if err != nil {
		return nil, err
	}
	return s.openOne(ctx, rule)
}

func (s *Service) Create(ctx context.Context, actor *auth.Identity, in CreateInput) (*models.OpenRule, error) {
	checker, err := s.deps.Permissions.Resolve(ctx, actor, in.ProjectID)
	if err != nil {
		return nil, err
	}
	if err := checker.Assert(ActionCreate); err != nil {
		return nil, err
	}
	var envID *uuid.UUID
	if in.Environment != nil && *in.Environment != "" {
		if envID, err = s.resolveEnv(ctx, in.ProjectID, *in.Environment); err != nil {
			return nil, err
		}
	}
	config := shapeFor(in.Type, in.Config)
	encrypted, err := s.checkAndSeal(ctx, in.Type, in.ProjectID, models.Scope{EnvID: envID, SecretPath: in.SecretPath}, config, nil)
	if err != nil {
		return nil, err
	}
	if err := s.assertCapacity(ctx, actor.OrgID.String(), in.ProjectID, envID, in.Environment,
		"Delete rules you no longer use before creating another."); err != nil {
		return nil, err
	}
	rule, err := s.deps.Rules.Create(ctx, store.NewRule{Name: in.Name, Description: in.Description, ProjectID: in.ProjectID,
		EnvID: envID, SecretPath: in.SecretPath, Type: in.Type, IsActive: in.IsActive, EncryptedInputs: encrypted})
	if err != nil {
		return nil, err
	}
	return &models.OpenRule{Rule: rule, Config: config}, nil
}

func (s *Service) Update(ctx context.Context, actor *auth.Identity, in UpdateInput) (*models.OpenRule, error) {
	existing, err := s.findAllowed(ctx, actor, in.Type, in.RuleID, ActionEdit)
	if err != nil {
		return nil, err
	}
	projectID := existing.ProjectID()
	envID := existing.EnvID()
	if in.Environment != nil {
		envID = nil
		if slug := *in.Environment; slug != nil && *slug != "" {
			if envID, err = s.resolveEnv(ctx, projectID, *slug); err != nil {
				return nil, err
			}
		}
	}
	open, err := s.openOne(ctx, existing)
	if err != nil {
		return nil, err
	}
	config := open.Config
	for _, p := range []struct {
		patch  ConstraintsPatch
		target **models.Constraints
	}{{in.Key, &config.KeyConstraints}, {in.Value, &config.ValueConstraints}, {in.Password, &config.PasswordConstraints}} {
		if p.patch.Set {
			*p.target = p.patch.Value
		}
	}
	if in.Providers != nil {
		config.Providers = in.Providers
	}
	config = shapeFor(in.Type, config)
	secretPath := existing.Record().SecretPath
	if in.SecretPath != nil {
		secretPath = *in.SecretPath
	}
	encrypted, err := s.checkAndSeal(ctx, in.Type, projectID, models.Scope{EnvID: envID, SecretPath: secretPath}, config, &in.RuleID)
	if err != nil {
		return nil, err
	}
	if !sameEnv(envID, existing.EnvID()) {
		var slug *string
		if in.Environment != nil {
			slug = *in.Environment
		}
		if err := s.assertCapacity(ctx, actor.OrgID.String(), projectID, envID, slug,
			"Delete rules you no longer use there before moving this rule to it."); err != nil {
			return nil, err
		}
	}
	rule, err := s.deps.Rules.Update(ctx, in.RuleID, store.Patch{Name: in.Name, Description: in.Description,
		SetEnv: in.Environment != nil, EnvID: envID, SecretPath: in.SecretPath, IsActive: in.IsActive, EncryptedInputs: encrypted})
	if err != nil {
		return nil, err
	}
	if rule == nil {
		return nil, ruleNotFound(in.Type, in.RuleID)
	}
	return &models.OpenRule{Rule: rule, Config: config}, nil
}

func (s *Service) Delete(ctx context.Context, actor *auth.Identity, kind models.Type, ruleID uuid.UUID) (*models.OpenRule, error) {
	rule, err := s.findAllowed(ctx, actor, kind, ruleID, ActionDelete)
	if err != nil {
		return nil, err
	}
	open, err := s.openOne(ctx, rule)
	if err != nil {
		return nil, err
	}
	if err := s.deps.Rules.Delete(ctx, ruleID); err != nil {
		return nil, err
	}
	return open, nil
}

// FindConstraintsForGeneratedSecret merges the password constraints of every active rule of the type
// that covers the provider at the environment and path, and names those rules.
func (s *Service) FindConstraintsForGeneratedSecret(ctx context.Context, projectID string, envID uuid.UUID, secretPath string,
	kind models.Type, provider models.Provider) (models.Constraints, []string, error) {
	rules, err := s.deps.Rules.List(ctx, store.Filter{ProjectID: projectID, Type: &kind, ActiveOnly: true})
	if err != nil {
		return models.Constraints{}, nil, err
	}
	var sets []models.Constraints
	var names []string
	for _, rule := range rules {
		if !rule.Covers(envID, secretPath) {
			continue
		}
		open, err := s.openOne(ctx, rule)
		if err != nil {
			return models.Constraints{}, nil, err
		}
		if !open.Config.Covers(provider) {
			continue
		}
		if open.Config.PasswordConstraints != nil {
			sets = append(sets, *open.Config.PasswordConstraints)
		}
		names = append(names, rule.Name())
	}
	return models.Merge(sets), names, nil
}

func ruleNotFound(kind models.Type, id uuid.UUID) error {
	return errutil.NotFound("%s validation rule with ID '%s' not found", kind.Name(), id)
}

// findAllowed loads a rule addressed by ID alone. A project the actor cannot reach reads as a missing
// rule, so the refusal does not confirm the rule exists; a member lacking the action is refused.
func (s *Service) findAllowed(ctx context.Context, actor *auth.Identity, kind models.Type, id uuid.UUID, action Action) (*models.Rule, error) {
	rule, err := s.deps.Rules.FindByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if rule == nil {
		return nil, ruleNotFound(kind, id)
	}
	checker, err := s.deps.Permissions.Resolve(ctx, actor, rule.ProjectID())
	if err != nil {
		var e *errutil.Error
		if errors.As(err, &e) && (e.Status == 403 || e.Status == 404) {
			return nil, ruleNotFound(kind, id)
		}
		return nil, err
	}
	if err := checker.Assert(action); err != nil {
		return nil, err
	}
	if err := rule.AssertType(kind); err != nil {
		return nil, err
	}
	return rule, nil
}

func (s *Service) resolveEnv(ctx context.Context, projectID, slug string) (*uuid.UUID, error) {
	id, err := s.deps.Environments.FindIDBySlug(ctx, projectID, slug)
	if err != nil {
		return nil, err
	}
	if id == nil {
		return nil, errutil.NotFound("Environment '%s' not found in project with ID '%s'", slug, projectID)
	}
	return id, nil
}

// checkAndSeal runs every check a saved config must pass, in the TS order, and encrypts it.
func (s *Service) checkAndSeal(ctx context.Context, kind models.Type, projectID string, scope models.Scope, config models.Config, excludeID *uuid.UUID) ([]byte, error) {
	if err := config.Validate(kind); err != nil {
		return nil, err
	}
	if config.PreventsReuseAcrossSecrets() {
		enabled, err := s.deps.Projects.BlindIndexEnabled(ctx, projectID)
		if err != nil {
			return nil, err
		}
		if !enabled {
			return nil, errutil.BadRequest("Enable secret blind indexing on this project before preventing reuse of a value another secret already holds")
		}
	}
	existing, err := s.deps.Rules.List(ctx, store.Filter{ProjectID: projectID, Type: &kind})
	if err != nil {
		return nil, err
	}
	opened, err := s.open(ctx, projectID, existing)
	if err != nil {
		return nil, err
	}
	if err := models.AssertNoOverlap(kind, scope, config, opened, excludeID); err != nil {
		return nil, err
	}
	plain, err := encodeConfig(kind, config)
	if err != nil {
		return nil, err
	}
	return s.deps.Cipher.Encrypt(ctx, projectID, plain)
}

// assertCapacity applies the plan's cap. Rules for every environment share one bucket of their own.
func (s *Service) assertCapacity(ctx context.Context, orgID, projectID string, envID *uuid.UUID, environment *string, wayOut string) error {
	if !s.deps.Limits.RulesPerEnvironmentCapped(ctx, orgID) {
		return nil
	}
	used, err := s.deps.Rules.CountInEnv(ctx, projectID, envID)
	if err != nil {
		return err
	}
	return s.deps.Limits.AssertRulesPerEnvironment(ctx, orgID, used, func(limitMax int) string {
		if environment != nil && *environment != "" {
			return fmt.Sprintf("Environment '%s' already has the maximum of %d secret validation rules. %s", *environment, limitMax, wayOut)
		}
		return fmt.Sprintf("Project already has the maximum of %d secret validation rules that apply to all environments. %s", limitMax, wayOut)
	})
}

func (s *Service) open(ctx context.Context, projectID string, rules []*models.Rule) ([]models.OpenRule, error) {
	out := make([]models.OpenRule, 0, len(rules))
	for _, rule := range rules {
		open, err := s.openOne(ctx, rule)
		if err != nil {
			return nil, err
		}
		out = append(out, *open)
	}
	return out, nil
}

func (s *Service) openOne(ctx context.Context, rule *models.Rule) (*models.OpenRule, error) {
	plain, err := s.deps.Cipher.Decrypt(ctx, rule.ProjectID(), rule.Record().EncryptedInputs)
	if err != nil {
		return nil, err
	}
	config, err := decodeConfig(rule.Type(), plain)
	if err != nil {
		return nil, errutil.InternalServer("Failed to read secret validation rule").WithErrf("secretvalidationrule.open(%s): %w", rule.ID(), err)
	}
	return &models.OpenRule{Rule: rule, Config: config}, nil
}

func sameEnv(a, b *uuid.UUID) bool {
	return a == nil && b == nil || a != nil && b != nil && *a == *b
}
