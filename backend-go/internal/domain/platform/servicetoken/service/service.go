// Package service holds the service token use cases: create, delete and the token's own read.
package service

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"time"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/platform/servicetoken/models"
	"github.com/infisical/api/internal/domain/platform/servicetoken/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/crypto/password"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
)

const (
	subjectServiceTokens = "service-tokens"
	subjectSecrets       = "secrets"
	subjectSecretImports = "secret-imports"
	subjectSecretFolders = "secret-folders"

	exceedsCallerMessage = "Cannot create service token whose permissions exceed the caller's permissions"
)

// ProjectPermissions resolves the actor's Secrets Manager permission on a project.
type ProjectPermissions interface {
	SecretsPermission(ctx context.Context, actor *auth.Identity, projectID string) (*casl.Ability, error)
}

// Environments tells how many of the slugs name an environment of the project.
type Environments interface {
	CountBySlugs(ctx context.Context, projectID string, slugs []string) (int, error)
}

// Limits reads the org's resource limits.
type Limits interface {
	ResourceLimits(ctx context.Context, orgID string) licensemodels.ResourceLimits
}

// Creator is the user who created a token, as the deprecated Python SDK reads it.
type Creator struct {
	ID          string
	AuthMethods []string
	CreatedAt   time.Time
	UpdatedAt   time.Time
	Devices     any
	Email       *string
	FirstName   *string
	LastName    *string
}

type Users interface {
	// FindCreator returns nil when the user is gone.
	FindCreator(ctx context.Context, userID string) (*Creator, error)
}

type Deps struct {
	Tokens       store.Store
	Permissions  ProjectPermissions
	Environments Environments
	Limits       Limits
	Users        Users
	SaltRounds   int
	Now          func() time.Time
}

type Service struct{ deps Deps }

func New(deps Deps) *Service {
	if deps.Now == nil {
		deps.Now = time.Now
	}
	return &Service{deps: deps}
}

type CreateInput struct {
	Name         string
	ProjectID    string
	Scopes       []models.Scope
	Permissions  []models.Permission
	EncryptedKey string
	IV           string
	Tag          string
	// ExpiresInSeconds of zero means the token never expires.
	ExpiresInSeconds float64
}

type Created struct {
	Token  *models.Token
	Bearer string
}

// Create issues a token that can do no more inside its scopes than the actor can.
func (s *Service) Create(ctx context.Context, actor *auth.Identity, in CreateInput) (*Created, error) {
	permission, err := s.deps.Permissions.SecretsPermission(ctx, actor, in.ProjectID)
	if err != nil {
		return nil, err
	}
	if err := permission.Assert("create", subjectServiceTokens, nil); err != nil {
		return nil, err
	}
	token, err := models.New(models.NewInput{
		Name: in.Name, ProjectID: in.ProjectID, CreatedBy: actor.ActorID.String(), Scopes: in.Scopes, Permissions: in.Permissions,
		EncryptedKey: in.EncryptedKey, IV: in.IV, Tag: in.Tag, ExpiresInSeconds: in.ExpiresInSeconds,
	}, s.deps.Now())
	if err != nil {
		return nil, err
	}
	if err := assertActorHoldsScopes(permission, token); err != nil {
		return nil, err
	}
	if err := assertWithinActorBoundary(permission, token); err != nil {
		return nil, err
	}

	var slugs []string
	seen := map[string]bool{}
	for _, scope := range in.Scopes {
		if !seen[scope.Environment] {
			seen[scope.Environment] = true
			slugs = append(slugs, scope.Environment)
		}
	}
	found, err := s.deps.Environments.CountBySlugs(ctx, in.ProjectID, slugs)
	if err != nil {
		return nil, err
	}
	if found != len(slugs) {
		return nil, errutil.NotFound("One or more selected environments not found")
	}

	limits := s.deps.Limits.ResourceLimits(ctx, actor.OrgID.String())
	if limits.Max(licensemodels.ResourceServiceTokensPerProject) != nil {
		used, err := s.deps.Tokens.CountByProjectOnPrimary(ctx, in.ProjectID)
		if err != nil {
			return nil, err
		}
		err = limits.AssertWithin(licensemodels.ResourceServiceTokensPerProject, used, 1, func(limitMax int) string {
			return fmt.Sprintf("Project already has the maximum of %d service tokens. Delete service tokens you no longer use before creating another.", limitMax)
		})
		if err != nil {
			return nil, err
		}
	}

	secretBytes := make([]byte, 16)
	if _, err := rand.Read(secretBytes); err != nil {
		return nil, errutil.InternalServer("Failed to generate service token").WithErr(err)
	}
	secret := hex.EncodeToString(secretBytes)
	hash, err := password.Hash(secret, s.deps.SaltRounds)
	if err != nil {
		return nil, errutil.InternalServer("Failed to generate service token").WithErr(err)
	}
	token.SetSecretHash(hash)
	stored, err := s.deps.Tokens.Insert(ctx, token)
	if err != nil {
		return nil, err
	}
	return &Created{Token: stored, Bearer: stored.Bearer(secret)}, nil
}

// assertActorHoldsScopes checks, scope by scope, that the actor can do to secrets what the token will.
func assertActorHoldsScopes(permission *casl.Ability, token *models.Token) error {
	for _, scope := range token.Scopes() {
		fields := map[string]any{"environment": scope.Environment, "secretPath": scope.SecretPath}
		if err := permission.Assert("create", subjectSecrets, fields); err != nil {
			return err
		}
		// "read" is the legacy umbrella over readValue and describeSecret.
		if token.CanRead() && !permission.Can("read", subjectSecrets, fields) {
			for _, action := range []string{"readValue", "describeSecret"} {
				if err := permission.Assert(action, subjectSecrets, fields); err != nil {
					return err
				}
			}
		}
		if token.CanWrite() {
			for _, action := range []string{"edit", "delete"} {
				if err := permission.Assert(action, subjectSecrets, fields); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

// assertWithinActorBoundary compares everything the token grants with the actor's permission. A
// reading token passes when either spelling of read fits: the legacy umbrella or the granular pair.
func assertWithinActorBoundary(permission *casl.Ability, token *models.Token) error {
	legacy, err := casl.NewAbility(tokenRules(token, true))
	if err != nil {
		return errutil.InternalServer("Failed to build service token permission").WithErr(err)
	}
	missing := casl.ValidatePermissionBoundary(permission, legacy)
	if len(missing) > 0 && token.CanRead() {
		granular, err := casl.NewAbility(tokenRules(token, false))
		if err != nil {
			return errutil.InternalServer("Failed to build service token permission").WithErr(err)
		}
		granularMissing := casl.ValidatePermissionBoundary(permission, granular)
		if len(granularMissing) < len(missing) {
			missing = granularMissing
		}
	}
	if len(missing) == 0 {
		return nil
	}
	return errutil.Forbidden("%s", exceedsCallerMessage).
		WithName(casl.PermissionBoundaryErrorName).
		WithDetails(map[string]any{"missingPermissions": missing})
}

// tokenRules is what a token grants: its permissions on secrets, imports and folders inside each scope.
// Folder read is implied for everyone, so a reading token gets no folder rule.
func tokenRules(token *models.Token, legacyRead bool) []casl.Rule {
	var rules []casl.Rule
	for _, scope := range token.Scopes() {
		conditions := map[string]any{"secretPath": map[string]any{"$glob": scope.SecretPath}, "environment": scope.Environment}
		grant := func(action, subject string) {
			rules = append(rules, casl.Rule{Action: casl.StringList{action}, Subject: casl.StringList{subject}, Conditions: conditions})
		}
		for _, subject := range []string{subjectSecrets, subjectSecretImports, subjectSecretFolders} {
			if token.CanWrite() {
				grant("edit", subject)
				grant("create", subject)
				grant("delete", subject)
			}
			if !token.CanRead() || subject == subjectSecretFolders {
				continue
			}
			if !legacyRead && subject == subjectSecrets {
				grant("readValue", subject)
				grant("describeSecret", subject)
				continue
			}
			grant("read", subject)
		}
	}
	return rules
}

// Delete removes a token of a project the actor may delete service tokens in.
func (s *Service) Delete(ctx context.Context, actor *auth.Identity, id string) (*models.Token, error) {
	token, err := s.deps.Tokens.FindByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if token == nil {
		return nil, notFound(id)
	}
	permission, err := s.deps.Permissions.SecretsPermission(ctx, actor, token.ProjectID())
	if err != nil {
		return nil, err
	}
	if err := permission.Assert("delete", subjectServiceTokens, nil); err != nil {
		return nil, err
	}
	deleted, err := s.deps.Tokens.DeleteByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if deleted == nil {
		return nil, notFound(id)
	}
	return deleted, nil
}

type Own struct {
	Token   *models.Token
	Creator *Creator
}

// GetOwn returns the token the request was authenticated with, and the user who created it.
func (s *Service) GetOwn(ctx context.Context, actor *auth.Identity) (*Own, error) {
	id := actor.ActorID.String()
	if actor.Actor != auth.ActorTypeService {
		return nil, notFound(id)
	}
	token, err := s.deps.Tokens.FindByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if token == nil {
		return nil, notFound(id)
	}
	creator, err := s.deps.Users.FindCreator(ctx, token.CreatedBy())
	if err != nil {
		return nil, err
	}
	if creator == nil {
		return nil, errutil.NotFound("Service token with ID %s has no associated creator", token.ID())
	}
	return &Own{Token: token, Creator: creator}, nil
}

func notFound(id string) *errutil.Error {
	return errutil.NotFound("Service token with ID '%s' not found", id)
}
