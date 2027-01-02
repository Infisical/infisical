package service

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"slices"
	"strings"

	license "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/platform/workflowintegration/clients/slack"
	"github.com/infisical/api/internal/domain/platform/workflowintegration/models"
	"github.com/infisical/api/internal/domain/platform/workflowintegration/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type SlackConfig interface {
	SlackCredentials(context.Context) (slack.Credentials, error)
	SlackCommandsEnabled(context.Context) (bool, error)
}

type OrgTokenCipher interface {
	Encrypt([]byte) ([]byte, error)
	Decrypt([]byte) ([]byte, error)
}

type OrgTokenKeys interface {
	OrgTokenCipher(context.Context, string) (OrgTokenCipher, error)
}

type SlackLimits interface {
	GetResourceLimits(context.Context, string) license.ResourceLimits
}

type SlackClient interface {
	GenerateInstallURL(slack.Credentials, slack.InstallOptions) (string, error)
	ExchangeInstall(context.Context, slack.Credentials, string, string) (slack.Installation, error)
	ListChannels(context.Context, string) ([]slack.Channel, error)
}

type SlackDeps struct {
	Store      store.Store
	Tx         pgtx.Runner[store.Store]
	Permission Permission
	Config     SlackConfig
	Keys       OrgTokenKeys
	Client     SlackClient
	Limits     SlackLimits
	SiteURL    string
	IsCloud    bool
}

type SlackIntegration struct {
	deps   *SlackDeps
	logger *slog.Logger
}

func NewSlackIntegration(logger *slog.Logger, deps *SlackDeps) *SlackIntegration {
	return &SlackIntegration{deps: deps, logger: logger}
}

type installMetadata struct {
	ID          string  `json:"id,omitempty"`
	OrgID       string  `json:"orgId"`
	Slug        string  `json:"slug,omitempty"`
	Description *string `json:"description,omitempty"`
	ReturnTo    string  `json:"returnTo,omitempty"`
}

func isReturnPathInOrg(orgID, returnTo string) bool {
	return strings.HasPrefix(returnTo, "/organizations/"+orgID+"/")
}

func slackNotFound(id string) error {
	return errutil.NotFound("Slack integration with ID %s not found", id)
}

func (s *SlackIntegration) GetInstallURL(ctx context.Context, actor *auth.Identity, slug string, description *string) (string, error) {
	if err := s.deps.Permission.AssertSettings(ctx, actor, SettingsCreate, ""); err != nil {
		return "", err
	}
	orgID := actor.OrgID.String()
	limits := s.deps.Limits.GetResourceLimits(ctx, orgID)
	// An install URL must account for integrations just created on the primary.
	if err := assertWithinWorkflowLimit(ctx, s.deps.Store, limits, orgID, 1, pgtx.Primary); err != nil {
		return "", err
	}
	return s.installURL(ctx, installMetadata{OrgID: orgID, Slug: slug, Description: description})
}

func (s *SlackIntegration) GetReinstallURL(ctx context.Context, actor *auth.Identity, id, returnTo string) (string, *models.WorkflowIntegration, error) {
	integration, err := s.findAndAuthorize(ctx, actor, id, SettingsCreate, slackNotFound(id))
	if err != nil {
		return "", nil, err
	}
	if !isReturnPathInOrg(integration.OrgID(), returnTo) {
		returnTo = ""
	}
	u, err := s.installURL(ctx, installMetadata{ID: id, OrgID: integration.OrgID(), ReturnTo: returnTo})
	return u, integration, err
}

func (s *SlackIntegration) installURL(ctx context.Context, metadata installMetadata) (string, error) {
	credentials, err := s.credentials(ctx)
	if err != nil {
		return "", err
	}
	scopes := slices.Clone(models.SlackChannelBotScopes)
	if credentials.SigningSecret != "" {
		scopes = append(scopes, models.SlackDirectMessageBotScopes...)
		enabled, err := s.deps.Config.SlackCommandsEnabled(ctx)
		if err != nil {
			return "", err
		}
		if enabled {
			scopes = append(scopes, models.SlackCommandBotScopes...)
		}
	}
	raw, err := json.Marshal(metadata)
	if err != nil {
		return "", fmt.Errorf("encode Slack install metadata: %w", err)
	}
	return s.deps.Client.GenerateInstallURL(credentials, slack.InstallOptions{
		Scopes: scopes, Metadata: string(raw), RedirectURI: s.deps.SiteURL + "/api/v1/workflow-integrations/slack/oauth_redirect",
	})
}

func (s *SlackIntegration) HandleOAuthCallback(ctx context.Context, code, state, callbackError string) (string, error) {
	credentials, err := s.credentials(ctx)
	if err != nil {
		return "", err
	}
	if callbackError == "access_denied" {
		return s.deps.SiteURL, nil
	}
	install, err := s.deps.Client.ExchangeInstall(ctx, credentials, code, state)
	if err == nil {
		var metadata installMetadata
		if json.Unmarshal([]byte(install.Metadata), &metadata) != nil || metadata.OrgID == "" {
			err = errutil.BadRequest("The Slack install did not come from Infisical")
		} else if err = s.storeInstall(ctx, &install, metadata); err == nil {
			if isReturnPathInOrg(metadata.OrgID, metadata.ReturnTo) {
				return s.deps.SiteURL + metadata.ReturnTo, nil
			}
			return s.deps.SiteURL + "/organizations/" + metadata.OrgID + "/settings?selectedTab=workflow-integrations", nil
		}
	}
	s.logger.WarnContext(ctx, "Slack installation failed", "reason", fmt.Sprintf("%T", err))
	return s.deps.SiteURL, nil
}

func (s *SlackIntegration) storeInstall(ctx context.Context, install *slack.Installation, metadata installMetadata) error {
	if install.IsEnterpriseInstall {
		return errutil.BadRequest("Enterprise not yet supported")
	}
	cipher, err := s.deps.Keys.OrgTokenCipher(ctx, metadata.OrgID)
	if err != nil {
		return err
	}
	token, err := cipher.Encrypt([]byte(install.BotAccessToken))
	if err != nil {
		return err
	}
	data := models.SlackInstallation{
		TeamID: install.TeamID, TeamName: install.TeamName, SlackUserID: install.SlackUserID,
		SlackAppID: install.SlackAppID, SlackBotID: install.SlackBotID, SlackBotUserID: install.SlackBotUserID,
		BotScopes: install.BotScopes, EncryptedBotAccessToken: token,
	}
	if metadata.ID != "" {
		return s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Store, _ *pgtx.Tx) error {
			current, err := st.FindByIDForUpdate(ctx, metadata.ID)
			if err != nil {
				return err
			}
			if current == nil || !current.BelongsTo(metadata.OrgID, models.ProviderSlack) {
				return slackNotFound(metadata.ID)
			}
			if err := current.ReinstallSlack(data); err != nil {
				return err
			}
			return st.Save(ctx, current)
		})
	}
	integration := models.NewSlack(metadata.OrgID, metadata.Slug, metadata.Description, data)
	limits := s.deps.Limits.GetResourceLimits(ctx, metadata.OrgID)
	return s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Store, _ *pgtx.Tx) error {
		// Slack already granted consent, so a completed install can go one over the cap.
		if err := assertWithinWorkflowLimit(ctx, st, limits, metadata.OrgID, 0, pgtx.Primary); err != nil {
			return err
		}
		return st.Create(ctx, integration)
	})
}

func assertWithinWorkflowLimit(ctx context.Context, st store.Store, limits license.ResourceLimits, orgID string, adding int, from pgtx.ReadFrom) error {
	const limit = license.ResourceWorkflowIntegrationsPerOrg
	if limits.Max(limit) == nil {
		return nil
	}
	used, err := st.CountInOrgTreeOf(ctx, orgID, from)
	if err != nil {
		return err
	}
	return limits.AssertWithin(limit, used, adding, func(maximum int) string {
		return fmt.Sprintf("Your organization and its sub-organizations already have the maximum of %d Slack and Microsoft Teams integrations. Delete integrations you no longer use before adding another.", maximum)
	})
}

func (s *SlackIntegration) credentials(ctx context.Context) (slack.Credentials, error) {
	credentials, err := s.deps.Config.SlackCredentials(ctx)
	if err != nil {
		return slack.Credentials{}, err
	}
	if credentials.ClientID != "" && credentials.ClientSecret != "" {
		return credentials, nil
	}
	if s.deps.IsCloud {
		return slack.Credentials{}, errutil.BadRequest("Invalid Slack configuration. Please contact the Infisical team.")
	}
	return slack.Credentials{}, errutil.BadRequest("Invalid Slack configuration. Contact your instance admin to setup Slack integration in the Admin settings. Your configuration is missing Slack client ID and secret.")
}

func (s *SlackIntegration) findAndAuthorize(ctx context.Context, actor *auth.Identity, id string, action SettingsAction, notFound error) (*models.WorkflowIntegration, error) {
	integration, err := s.deps.Store.FindByID(ctx, id, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if integration == nil || !integration.IsProvider(models.ProviderSlack) {
		return nil, notFound
	}
	if err := s.deps.Permission.AssertSettings(ctx, actor, action, integration.OrgID()); err != nil {
		return nil, err
	}
	return integration, nil
}

func (s *SlackIntegration) List(ctx context.Context, actor *auth.Identity) ([]*models.WorkflowIntegration, error) {
	if err := s.deps.Permission.AssertSettings(ctx, actor, SettingsCreate, ""); err != nil {
		return nil, err
	}
	return s.deps.Store.ListByOrg(ctx, actor.OrgID.String(), store.Filter{Provider: models.ProviderSlack})
}

func (s *SlackIntegration) GetByID(ctx context.Context, actor *auth.Identity, id string) (*models.WorkflowIntegration, error) {
	return s.findAndAuthorize(ctx, actor, id, SettingsRead, errutil.NotFound("Slack integration not found."))
}

func (s *SlackIntegration) AssertCanRead(ctx context.Context, actor *auth.Identity, id string) (*models.WorkflowIntegration, error) {
	return s.findAndAuthorize(ctx, actor, id, SettingsRead, slackNotFound(id))
}

func (s *SlackIntegration) ListChannels(ctx context.Context, actor *auth.Identity, id string) ([]slack.Channel, error) {
	integration, err := s.AssertCanRead(ctx, actor, id)
	if err != nil {
		return nil, err
	}
	cipher, err := s.deps.Keys.OrgTokenCipher(ctx, integration.OrgID())
	if err != nil {
		return nil, err
	}
	installation, err := integration.SlackInstallation()
	if err != nil {
		return nil, err
	}
	token, err := cipher.Decrypt(installation.EncryptedBotAccessToken)
	if err != nil {
		return nil, err
	}
	return s.deps.Client.ListChannels(ctx, string(token))
}

type SlackUpdate struct {
	Slug                 *string
	Description          *string
	SlashCommandsEnabled *bool
}

func (s *SlackIntegration) Update(ctx context.Context, actor *auth.Identity, id string, input SlackUpdate) (*models.WorkflowIntegration, error) {
	if _, err := s.findAndAuthorize(ctx, actor, id, SettingsEdit, slackNotFound(id)); err != nil {
		return nil, err
	}
	if input.SlashCommandsEnabled != nil && *input.SlashCommandsEnabled {
		ok, err := s.slashCommandsConfigured(ctx)
		if err != nil {
			return nil, err
		}
		if !ok {
			return nil, errutil.BadRequest("Slash commands aren't set up on this instance yet. Ask your instance admin to add the /infisical command to the Slack app.")
		}
	}
	var updated *models.WorkflowIntegration
	err := s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Store, _ *pgtx.Tx) error {
		current, err := st.FindByIDForUpdate(ctx, id)
		if err != nil {
			return err
		}
		if current == nil {
			return slackNotFound(id)
		}
		current.Rename(input.Slug, input.Description)
		if err := st.Save(ctx, current); err != nil {
			return err
		}
		if input.SlashCommandsEnabled != nil {
			if err := current.ChangeSlashCommands(*input.SlashCommandsEnabled); err != nil {
				return err
			}
			if err := st.Save(ctx, current); err != nil {
				return err
			}
		}
		updated = current
		return nil
	})
	return updated, err
}

func (s *SlackIntegration) slashCommandsConfigured(ctx context.Context) (bool, error) {
	credentials, err := s.deps.Config.SlackCredentials(ctx)
	if err != nil || credentials.SigningSecret == "" {
		return false, err
	}
	return s.deps.Config.SlackCommandsEnabled(ctx)
}

func (s *SlackIntegration) SlashCommandsReadiness(ctx context.Context, integrations []*models.WorkflowIntegration) (map[string]models.SlackReadiness, error) {
	configured, err := s.slashCommandsConfigured(ctx)
	if err != nil {
		return nil, err
	}
	result := make(map[string]models.SlackReadiness, len(integrations))
	for _, integration := range integrations {
		if !configured {
			result[integration.ID()] = models.SlackInstanceNotConfigured
			continue
		}
		installation, err := integration.SlackInstallation()
		if err != nil {
			return nil, err
		}
		result[integration.ID()] = models.SlackNeedsReconnect
		if installation.CanReceiveCommands() {
			result[integration.ID()] = models.SlackReady
		}
	}
	return result, nil
}

func (s *SlackIntegration) Delete(ctx context.Context, actor *auth.Identity, id string) (*models.WorkflowIntegration, error) {
	integration, err := s.findAndAuthorize(ctx, actor, id, SettingsDelete, slackNotFound(id))
	if err != nil {
		return nil, err
	}
	if err := s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Store, _ *pgtx.Tx) error {
		return st.Delete(ctx, id)
	}); err != nil {
		return nil, err
	}
	return integration, nil
}
