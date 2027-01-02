package service

import (
	"context"
	"errors"
	"log/slog"

	"github.com/google/uuid"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/metric"

	"github.com/infisical/api/internal/domain/platform/projectbot/models"
	"github.com/infisical/api/internal/domain/platform/projectbot/store"
	projectmodels "github.com/infisical/api/internal/domain/platform/projects/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/crypto/asymmetric"
	"github.com/infisical/api/internal/platform/crypto/cryptoerr"
	"github.com/infisical/api/internal/platform/crypto/rootkey"
	"github.com/infisical/api/internal/platform/crypto/symmetric"
	"github.com/infisical/api/internal/platform/errutil"
)

const (
	projectV2 = 2
)

type Action string

const (
	Read Action = "read"
	Edit Action = "edit"
)

type Permission interface {
	AssertIntegrations(ctx context.Context, actor *auth.Identity, projectID string, action Action) error
}

type Projects interface {
	FindProject(ctx context.Context, projectID string) (*projectmodels.Project, error)
	FindByBotID(ctx context.Context, botID string) (*projectmodels.Project, error)
}

type LegacyCipher interface {
	Encrypt(data string) (rootkey.Encrypted, error)
	Decrypt(enc symmetric.Encrypted, encoding string) (string, error)
}

type LegacyKeySource interface {
	FindMemberKey(ctx context.Context, projectID string) (*MemberKey, error)
}

type MemberKey struct {
	UserID          uuid.UUID
	PrivateKey      symmetric.Encrypted
	Encoding        string
	ProjectKey      models.ProjectKey
	SenderPublicKey string
}

type Deps struct {
	Store          store.Store
	Permission     Permission
	Projects       Projects
	LegacyKeys     LegacyKeySource
	Cipher         LegacyCipher
	LegacyKeyUsage metric.Int64Counter
}

type Service struct {
	deps   *Deps
	logger *slog.Logger
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{deps: deps, logger: logger}
}

type FindBotInput struct {
	ProjectID  string
	KeyPair    asymmetric.KeyPair
	ProjectKey *models.ProjectKey
}

func (s *Service) FindBotByProjectID(ctx context.Context, actor *auth.Identity, in FindBotInput) (*models.Bot, error) {
	if err := s.deps.Permission.AssertIntegrations(ctx, actor, in.ProjectID, Read); err != nil {
		return nil, err
	}
	bot, err := s.deps.Store.FindByProject(ctx, in.ProjectID)
	if err != nil || bot != nil {
		return bot, err
	}
	project, err := s.deps.Projects.FindProject(ctx, in.ProjectID)
	if err != nil {
		return nil, err
	}
	if project == nil {
		return nil, errutil.InternalServer("Project disappeared during bot creation")
	}
	if project.Version() == projectV2 || project.Version() == projectmodels.VersionV3 {
		return nil, errutil.BadRequest("Failed to create bot, project is upgraded.")
	}
	keys := in.KeyPair
	if keys.PrivateKey == "" || keys.PublicKey == "" {
		keys, err = asymmetric.GenerateKeyPair()
		if err != nil {
			return nil, keyError("Failed to generate project bot keys", err)
		}
	}
	sealed, err := s.sealPrivateKey(ctx, in.ProjectID, keys.PrivateKey)
	if err != nil {
		return nil, err
	}
	bot, err = models.New(in.ProjectID, models.DefaultName, keys.PublicKey, &sealed)
	if err != nil {
		return nil, err
	}
	if in.ProjectKey != nil {
		bot.AttachInitialKey(*in.ProjectKey)
	}
	return s.createBot(ctx, bot)
}

func (s *Service) SetBotActiveState(ctx context.Context, actor *auth.Identity, botID string, active bool, key models.ProjectKey) (*models.Bot, error) {
	bot, err := s.deps.Store.FindByID(ctx, botID)
	if err != nil {
		return nil, err
	}
	if bot == nil {
		return nil, botNotFound(botID)
	}
	if err := s.deps.Permission.AssertIntegrations(ctx, actor, bot.ProjectID(), Edit); err != nil {
		return nil, err
	}
	project, err := s.deps.Projects.FindByBotID(ctx, botID)
	if err != nil {
		return nil, err
	}
	if project == nil {
		return nil, errutil.NotFound("Project not found for bot with ID '%s'", botID)
	}
	if project.Version() == projectV2 {
		return nil, errutil.BadRequest("Failed to set bot active for upgraded project. Bot is already active")
	}
	if active {
		if err := bot.Activate(key, actor.ActorID); err != nil {
			return nil, errutil.NotFound("Bot key not found for bot in project with ID '%s'. Failed to set bot state to active.", botID)
		}
	} else {
		bot.Deactivate()
	}
	saved, err := s.deps.Store.SaveActivation(ctx, bot)
	if err != nil {
		return nil, err
	}
	if saved == nil {
		return nil, errutil.BadRequest("Project bot with ID '%s' not found. Failed to update bot.", botID)
	}
	return saved, nil
}

func (s *Service) FindProjectByBotID(ctx context.Context, botID string) (*projectmodels.Project, error) {
	project, err := s.deps.Projects.FindByBotID(ctx, botID)
	if err != nil {
		return nil, botNotFound(botID).WithErr(err)
	}
	return project, nil
}

type ProjectKeyResult struct {
	Project           *projectmodels.Project
	UseSecretV2Bridge bool
	BotID             uuid.UUID
	Key               string
}

func (s *Service) GetBotKey(ctx context.Context, projectID string, requireBotKey bool) (ProjectKeyResult, error) {
	project, err := s.deps.Projects.FindProject(ctx, projectID)
	if err != nil {
		return ProjectKeyResult{}, err
	}
	if project == nil {
		return ProjectKeyResult{}, errutil.NotFound("Project with ID '%s' not found during bot lookup. Are you sure you are using the correct project ID?", projectID)
	}
	if project.Version() == projectmodels.VersionV3 && !requireBotKey {
		return ProjectKeyResult{Project: project, UseSecretV2Bridge: true}, nil
	}
	bot, err := s.deps.Store.FindByProject(ctx, projectID)
	if err != nil {
		return ProjectKeyResult{}, err
	}
	if bot == nil || !bot.HasActiveKey() {
		return s.recoverBotKey(ctx, project, bot)
	}
	key, err := s.openProjectKey(ctx, bot)
	if err != nil {
		return ProjectKeyResult{}, err
	}
	return ProjectKeyResult{Project: project, BotID: bot.ID(), Key: key}, nil
}

func (s *Service) recoverBotKey(ctx context.Context, project *projectmodels.Project, bot *models.Bot) (ProjectKeyResult, error) {
	projectID := project.ID()
	member, err := s.deps.LegacyKeys.FindMemberKey(ctx, projectID)
	if err != nil {
		return ProjectKeyResult{}, err
	}
	if member == nil {
		return ProjectKeyResult{}, errutil.NotFound("Project bot not found for project with ID '%s'. Please ask an administrator to log-in to the Infisical Console.", projectID)
	}
	if member.SenderPublicKey == "" {
		return ProjectKeyResult{}, errutil.NotFound("Project bot not found for project with ID '%s'. Please ask an administrator to log-in to the Infisical Console and upgrade the project.", projectID)
	}
	var privateKey string
	if member.PrivateKey.Ciphertext != "" && member.PrivateKey.IV != "" && member.PrivateKey.Tag != "" && member.Encoding != "" {
		s.recordUsage(ctx, "decrypt", "user_private_key")
		s.logger.InfoContext(ctx, "Legacy root key used to read a server-held user private key", slog.String("projectId", projectID))
		privateKey, err = s.deps.Cipher.Decrypt(member.PrivateKey, member.Encoding)
		if err != nil {
			return ProjectKeyResult{}, keyError("Failed to decrypt legacy project member key", err)
		}
	}
	key, err := asymmetric.Decrypt(asymmetric.DecryptInput{PrivateKey: privateKey, PublicKey: member.SenderPublicKey,
		Ciphertext: member.ProjectKey.Ciphertext, Nonce: member.ProjectKey.Nonce})
	if err != nil {
		return ProjectKeyResult{}, keyError("Failed to decrypt legacy project key", err)
	}
	bot, key, err = s.storeRecoveredKey(ctx, projectID, bot, key, member.UserID, privateKey)
	if err != nil {
		return ProjectKeyResult{}, err
	}
	return ProjectKeyResult{Project: project, BotID: bot.ID(), Key: key}, nil
}

func (s *Service) storeRecoveredKey(ctx context.Context, projectID string, bot *models.Bot, projectKey string, senderID uuid.UUID, senderPrivateKey string) (*models.Bot, string, error) {
	pair, err := asymmetric.GenerateKeyPair()
	if err != nil {
		return nil, "", keyError("Failed to generate project bot keys", err)
	}
	sealed, err := s.sealPrivateKey(ctx, projectID, pair.PrivateKey)
	if err != nil {
		return nil, "", err
	}
	ciphertext, err := asymmetric.Encrypt(projectKey, pair.PublicKey, senderPrivateKey)
	if err != nil {
		return nil, "", keyError("Failed to encrypt project key for bot", err)
	}
	key := models.ProjectKey{Ciphertext: ciphertext.Ciphertext, Nonce: ciphertext.Nonce}
	if bot == nil {
		bot, err = models.New(projectID, models.GhostName, pair.PublicKey, &sealed)
		if err != nil {
			return nil, "", err
		}
		if err := bot.Activate(key, senderID); err != nil {
			return nil, "", err
		}
		created, err := s.createBot(ctx, bot)
		if err != nil {
			return nil, "", err
		}
		if created.ID() == bot.ID() {
			return created, projectKey, nil
		}
		if created.HasActiveKey() {
			winnerKey, err := s.openProjectKey(ctx, created)
			return created, winnerKey, err
		}
		bot = created
	}
	if err := bot.RotateAndActivate(pair.PublicKey, &sealed, key, senderID); err != nil {
		return nil, "", err
	}
	saved, err := s.deps.Store.SaveRotatedKeys(ctx, bot)
	if err == nil && saved == nil {
		err = errutil.InternalServer("Project bot disappeared during key recovery")
	}
	return saved, projectKey, err
}

func (s *Service) createBot(ctx context.Context, bot *models.Bot) (*models.Bot, error) {
	created, err := s.deps.Store.CreateIfMissing(ctx, bot)
	if err == nil && created == nil {
		err = errutil.InternalServer("Project bot disappeared during creation")
	}
	return created, err
}

func (s *Service) openProjectKey(ctx context.Context, bot *models.Bot) (string, error) {
	privateKey, err := s.GetBotPrivateKey(ctx, bot)
	if err != nil {
		return "", err
	}
	key, sender, err := bot.ActiveKey()
	if err != nil {
		return "", err
	}
	plaintext, err := asymmetric.Decrypt(asymmetric.DecryptInput{PrivateKey: privateKey, PublicKey: sender,
		Ciphertext: key.Ciphertext, Nonce: key.Nonce})
	if err != nil {
		return "", keyError("Failed to decrypt project bot key", err)
	}
	return plaintext, nil
}

func (s *Service) GetBotPrivateKey(ctx context.Context, bot *models.Bot) (string, error) {
	s.recordUsage(ctx, "decrypt", "project_bot")
	s.logger.InfoContext(ctx, "Legacy root key used to read a project bot key", slog.String("projectId", bot.ProjectID()))
	key := bot.PrivateKey()
	plaintext, err := s.deps.Cipher.Decrypt(symmetric.Encrypted{IV: key.IV, Tag: key.Tag, Ciphertext: key.Ciphertext}, key.Encoding)
	if err != nil {
		return "", keyError("Failed to decrypt project bot private key", err)
	}
	return plaintext, nil
}

func (s *Service) sealPrivateKey(ctx context.Context, projectID, privateKey string) (models.PrivateKey, error) {
	s.recordUsage(ctx, "encrypt", "project_bot")
	s.logger.InfoContext(ctx, "Legacy root key used to create a project bot", slog.String("projectId", projectID))
	encrypted, err := s.deps.Cipher.Encrypt(privateKey)
	if err != nil {
		return models.PrivateKey{}, keyError("Failed to encrypt project bot private key", err)
	}
	return models.PrivateKey{Ciphertext: encrypted.Ciphertext, IV: encrypted.IV, Tag: encrypted.Tag,
		Algorithm: encrypted.Algorithm, Encoding: encrypted.Encoding}, nil
}

func (s *Service) recordUsage(ctx context.Context, operation, surface string) {
	if s.deps.LegacyKeyUsage != nil {
		s.deps.LegacyKeyUsage.Add(ctx, 1, metric.WithAttributes(
			attribute.String("legacy_key.operation", operation), attribute.String("legacy_key.surface", surface)))
	}
}

func botNotFound(botID string) *errutil.Error {
	return errutil.NotFound("Project bot with ID '%s' not found", botID)
}

func keyError(message string, err error) error {
	var keyErr *errutil.Error
	if errors.As(err, &keyErr) && keyErr.Name == cryptoerr.Name {
		return err
	}
	return errutil.InternalServer("%s", message).WithErr(err)
}
