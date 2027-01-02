package service

import (
	"context"
	"log/slog"
	"slices"
	"sync"
	"time"

	"github.com/infisical/api/internal/domain/platform/workflowintegration/clients/microsoftteams"
	"github.com/infisical/api/internal/domain/platform/workflowintegration/models"
	"github.com/infisical/api/internal/domain/platform/workflowintegration/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const botNotInstalled = "Microsoft Teams bot is not installed in the configured Microsoft Teams Tenant"

type TeamsConfig interface {
	TeamsCredentials(context.Context) (microsoftteams.Credentials, time.Time, error)
}

type TeamsTokens interface {
	IssueToken(context.Context, microsoftteams.Credentials, string, models.MicrosoftTeamsTokenKind) (microsoftteams.IssuedToken, error)
}

type TeamsCatalog interface {
	VerifyTenantConsent(context.Context, microsoftteams.Credentials, string, string, string) (microsoftteams.TenantConsent, error)
	FindInstalledApp(context.Context, string, string) string
	ListTeamsWithChannels(context.Context, string, string) ([]microsoftteams.Team, error)
}

type TeamsCardSender interface {
	SendChannelCard(context.Context, string, string, string, map[string]any) *models.ChatPostRefusal
}

type TeamsBot interface {
	Initialize(microsoftteams.Credentials)
	IsInitialized() bool
	Process(context.Context, string, microsoftteams.Activity, func(context.Context, string) error) error
}

type TeamsDeps struct {
	Store      store.Store
	Tx         pgtx.Runner[store.Store]
	Permission Permission
	Keys       OrgTokenKeys
	Config     TeamsConfig
	Tokens     TeamsTokens
	Catalog    TeamsCatalog
	Cards      TeamsCardSender
	Bot        TeamsBot
	Limits     SlackLimits
	Now        func() time.Time
}

type MicrosoftTeams struct {
	logger          *slog.Logger
	deps            *TeamsDeps
	configMu        sync.Mutex
	configUpdatedAt time.Time
}

func NewMicrosoftTeams(logger *slog.Logger, deps *TeamsDeps) *MicrosoftTeams {
	return &MicrosoftTeams{logger: logger, deps: deps}
}

func (s *MicrosoftTeams) GetClientID(ctx context.Context, actor *auth.Identity) (string, error) {
	if err := s.deps.Permission.AssertSettings(ctx, actor, SettingsRead, ""); err != nil {
		return "", err
	}
	credentials, _, err := s.deps.Config.TeamsCredentials(ctx)
	if err != nil {
		return "", err
	}
	if credentials.AppID == "" {
		return "", errutil.BadRequest("Microsoft Teams app ID is not set")
	}
	return credentials.AppID, nil
}

func (s *MicrosoftTeams) credentials(ctx context.Context) (microsoftteams.Credentials, error) {
	credentials, _, err := s.deps.Config.TeamsCredentials(ctx)
	if err == nil && !credentials.Complete() {
		err = errutil.BadRequest("Microsoft Teams app ID, client secret, or bot ID is not set")
	}
	return credentials, err
}

type CompleteTeamsInput struct {
	TenantID, Slug, Code, RedirectURI string
	Description                       *string
}

func (s *MicrosoftTeams) Complete(ctx context.Context, actor *auth.Identity, input CompleteTeamsInput) (*models.WorkflowIntegration, error) {
	if err := s.deps.Permission.AssertSettings(ctx, actor, SettingsCreate, ""); err != nil {
		return nil, err
	}
	orgID := actor.OrgID.String()
	limits := s.deps.Limits.GetResourceLimits(ctx, orgID)
	if err := assertWithinWorkflowLimit(ctx, s.deps.Store, limits, orgID, 1, pgtx.Primary); err != nil {
		return nil, err
	}
	credentials, err := s.credentials(ctx)
	if err != nil {
		return nil, err
	}
	consent, err := s.deps.Catalog.VerifyTenantConsent(ctx, credentials, input.TenantID, input.Code, input.RedirectURI)
	if err != nil {
		return nil, err
	}
	if !consent.Verified {
		if consent.Reason == "consent-required" {
			return nil, errutil.BadRequest("Unable to verify tenant, please ensure that you have granted admin consent.")
		}
		return nil, errutil.BadRequest("Invalid %s token tenant ID. Expected %s, got %s", consent.Token, input.TenantID, consent.IssuedByTenantID)
	}

	integration := models.NewMicrosoftTeams(orgID, input.Slug, input.Description, input.TenantID)
	if err := s.installBot(ctx, integration, credentials, input.TenantID); err != nil {
		return nil, err
	}
	if err := s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Store, _ *pgtx.Tx) error {
		return st.Create(ctx, integration)
	}); err != nil {
		return nil, err
	}
	return integration, nil
}

func (s *MicrosoftTeams) installBot(ctx context.Context, integration *models.WorkflowIntegration, credentials microsoftteams.Credentials, tenant string) error {
	bot, botErr := s.deps.Tokens.IssueToken(ctx, credentials, tenant, models.MicrosoftTeamsTokenBotFramework)
	graph, graphErr := s.deps.Tokens.IssueToken(ctx, credentials, tenant, models.MicrosoftTeamsTokenGraph)
	cipher, err := s.deps.Keys.OrgTokenCipher(ctx, integration.OrgID())
	if err != nil {
		return err
	}
	for _, candidate := range []struct {
		kind   models.MicrosoftTeamsTokenKind
		issued microsoftteams.IssuedToken
		err    error
	}{{models.MicrosoftTeamsTokenBotFramework, bot, botErr}, {models.MicrosoftTeamsTokenGraph, graph, graphErr}} {
		if candidate.err != nil {
			s.logger.WarnContext(ctx, "Unable to issue Microsoft Teams token", "kind", candidate.kind, "tenantId", tenant)
			continue
		}
		encrypted, err := cipher.Encrypt([]byte(candidate.issued.AccessToken))
		if err != nil {
			return err
		}
		if err := integration.ChangeMicrosoftTeamsInstallation(func(installation models.MicrosoftTeamsInstallation) models.MicrosoftTeamsInstallation {
			return installation.WithToken(candidate.kind, encrypted, candidate.issued.ExpiresAt)
		}); err != nil {
			return err
		}
	}
	if botErr != nil || graphErr != nil {
		// Consent was verified; token issuance can be retried once the integration is pending.
		//nolint:nilerr
		return nil
	}
	if id := s.deps.Catalog.FindInstalledApp(ctx, graph.AccessToken, credentials.BotID); id != "" {
		if err := integration.ChangeMicrosoftTeamsInstallation(func(installation models.MicrosoftTeamsInstallation) models.MicrosoftTeamsInstallation {
			return installation.WithInternalAppID(id)
		}); err != nil {
			return err
		}
		integration.MarkInstalled()
	}
	return nil
}

func (s *MicrosoftTeams) token(ctx context.Context, integration *models.WorkflowIntegration, credentials microsoftteams.Credentials, kind models.MicrosoftTeamsTokenKind) (string, error) {
	installation, err := integration.MicrosoftTeamsInstallation()
	if err != nil {
		return "", err
	}
	cipher, err := s.deps.Keys.OrgTokenCipher(ctx, integration.OrgID())
	if err != nil {
		return "", err
	}
	if cached := installation.CachedToken(kind, s.deps.Now()); cached != nil {
		token, err := cipher.Decrypt(cached)
		return string(token), err
	}
	issued, err := s.deps.Tokens.IssueToken(ctx, credentials, installation.TenantID, kind)
	if err != nil {
		return "", err
	}
	encrypted, err := cipher.Encrypt([]byte(issued.AccessToken))
	if err != nil {
		return "", err
	}
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Store, _ *pgtx.Tx) error {
		current, err := st.FindByIDForUpdate(ctx, integration.ID())
		if err != nil || current == nil {
			return err
		}
		if err := current.ChangeMicrosoftTeamsInstallation(func(installation models.MicrosoftTeamsInstallation) models.MicrosoftTeamsInstallation {
			return installation.WithToken(kind, encrypted, issued.ExpiresAt)
		}); err != nil {
			return err
		}
		return st.Save(ctx, current)
	})
	return issued.AccessToken, err
}

func (s *MicrosoftTeams) BotToken(ctx context.Context, integration *models.WorkflowIntegration) (string, error) {
	if !s.deps.Bot.IsInitialized() {
		return "", errutil.BadRequest("Unable to send notification because the Microsoft Teams bot is uninitialized")
	}
	credentials, err := s.credentials(ctx)
	if err != nil {
		return "", err
	}
	return s.token(ctx, integration, credentials, models.MicrosoftTeamsTokenBotFramework)
}

func (s *MicrosoftTeams) SendChannelCard(ctx context.Context, token, team, channel string, card map[string]any) *models.ChatPostRefusal {
	return s.deps.Cards.SendChannelCard(ctx, token, team, channel, card)
}

func (s *MicrosoftTeams) probe(ctx context.Context, integration *models.WorkflowIntegration, credentials microsoftteams.Credentials) (appID, graphToken string) {
	if _, err := s.token(ctx, integration, credentials, models.MicrosoftTeamsTokenBotFramework); err != nil {
		s.logger.WarnContext(ctx, "Unable to probe Microsoft Teams installation", "integrationId", integration.ID(), "token", "bot")
		return "", ""
	}
	graphToken, err := s.token(ctx, integration, credentials, models.MicrosoftTeamsTokenGraph)
	if err != nil {
		s.logger.WarnContext(ctx, "Unable to probe Microsoft Teams installation", "integrationId", integration.ID(), "token", "graph")
		return "", ""
	}
	return s.deps.Catalog.FindInstalledApp(ctx, graphToken, credentials.BotID), graphToken
}

func (s *MicrosoftTeams) List(ctx context.Context, actor *auth.Identity) ([]*models.WorkflowIntegration, error) {
	if err := s.deps.Permission.AssertSettings(ctx, actor, SettingsCreate, ""); err != nil {
		return nil, err
	}
	return s.deps.Store.ListByOrg(ctx, actor.OrgID.String(), store.Filter{Provider: models.ProviderMicrosoftTeams, Status: models.StatusInstalled})
}

func teamsNotFound(id string) error {
	return errutil.NotFound("Microsoft Teams integration with ID %s not found", id)
}

func (s *MicrosoftTeams) authorize(ctx context.Context, actor *auth.Identity, id string, action SettingsAction, notFound error) (*models.WorkflowIntegration, error) {
	integration, err := s.deps.Store.FindByID(ctx, id, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if integration == nil || integration.Provider() != models.ProviderMicrosoftTeams {
		return nil, notFound
	}
	if err := s.deps.Permission.AssertSettings(ctx, actor, action, integration.OrgID()); err != nil {
		return nil, err
	}
	return integration, nil
}

func (s *MicrosoftTeams) GetByID(ctx context.Context, actor *auth.Identity, id string) (*models.WorkflowIntegration, error) {
	return s.authorize(ctx, actor, id, SettingsRead, errutil.NotFound("Microsoft Teams integration not found."))
}

func (s *MicrosoftTeams) Update(ctx context.Context, actor *auth.Identity, id string, slug, description *string) (*models.WorkflowIntegration, error) {
	if _, err := s.authorize(ctx, actor, id, SettingsEdit, teamsNotFound(id)); err != nil {
		return nil, err
	}
	return s.mutate(ctx, id, func(current *models.WorkflowIntegration) bool {
		current.Rename(slug, description)
		return true
	})
}

func (s *MicrosoftTeams) Delete(ctx context.Context, actor *auth.Identity, id string) (*models.WorkflowIntegration, error) {
	integration, err := s.authorize(ctx, actor, id, SettingsDelete, teamsNotFound(id))
	if err != nil {
		return nil, err
	}
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Store, _ *pgtx.Tx) error { return st.Delete(ctx, id) })
	return integration, err
}

func (s *MicrosoftTeams) mutate(ctx context.Context, id string, change func(*models.WorkflowIntegration) bool) (*models.WorkflowIntegration, error) {
	var result *models.WorkflowIntegration
	err := s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Store, _ *pgtx.Tx) error {
		current, err := st.FindByIDForUpdate(ctx, id)
		if err != nil {
			return err
		}
		if current == nil || current.Provider() != models.ProviderMicrosoftTeams {
			return teamsNotFound(id)
		}
		result = current
		if !change(current) {
			return nil
		}
		return st.Save(ctx, current)
	})
	return result, err
}

func (s *MicrosoftTeams) CheckInstallationStatus(ctx context.Context, actor *auth.Identity, id string) (*models.WorkflowIntegration, error) {
	integration, err := s.authorize(ctx, actor, id, SettingsEdit, teamsNotFound(id))
	if err != nil {
		return nil, err
	}
	credentials, err := s.credentials(ctx)
	if err != nil {
		return nil, err
	}
	appID, _ := s.probe(ctx, integration, credentials)
	installed := appID != ""
	current, err := s.mutate(ctx, id, func(current *models.WorkflowIntegration) bool {
		if installed == current.IsInstalled() {
			return false
		}
		if installed {
			current.MarkInstalled()
		} else {
			current.MarkPending()
		}
		return true
	})
	if err == nil && !installed {
		err = errutil.BadRequest(botNotInstalled)
	}
	return current, err
}

func (s *MicrosoftTeams) GetTeams(ctx context.Context, actor *auth.Identity, id string) (*models.WorkflowIntegration, []microsoftteams.Team, error) {
	integration, err := s.authorize(ctx, actor, id, SettingsRead, teamsNotFound(id))
	if err != nil {
		return nil, nil, err
	}
	if !s.deps.Bot.IsInitialized() {
		return nil, nil, errutil.BadRequest("Unable to get teams and channels because the Microsoft Teams bot is uninitialized")
	}
	credentials, err := s.credentials(ctx)
	if err != nil {
		return nil, nil, err
	}
	appID, token := s.probe(ctx, integration, credentials)
	if appID == "" {
		return nil, nil, errutil.BadRequest(botNotInstalled)
	}
	teams, err := s.deps.Catalog.ListTeamsWithChannels(ctx, token, appID)
	return integration, teams, err
}

func (s *MicrosoftTeams) HandleBotMessage(ctx context.Context, authorization string, activity microsoftteams.Activity) error {
	return s.deps.Bot.Process(ctx, authorization, activity, s.markTenantInstalled)
}

func (s *MicrosoftTeams) markTenantInstalled(ctx context.Context, tenantID string) error {
	found, err := s.deps.Store.ListMicrosoftTeamsByTenantID(ctx, tenantID, pgtx.Primary)
	if err != nil {
		return err
	}
	var pending []string
	for _, integration := range found {
		if !integration.IsInstalled() {
			pending = append(pending, integration.ID())
		}
	}
	if len(pending) == 0 {
		return nil
	}
	slices.Sort(pending)
	return s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Store, _ *pgtx.Tx) error {
		for _, id := range pending {
			current, err := st.FindByIDForUpdate(ctx, id)
			if err != nil {
				return err
			}
			if current != nil && current.Status() == models.StatusPending {
				current.MarkInstalled()
				if err := st.Save(ctx, current); err != nil {
					return err
				}
			}
		}
		return nil
	})
}

func (s *MicrosoftTeams) SyncBotWithConfig(ctx context.Context) error {
	s.configMu.Lock()
	defer s.configMu.Unlock()
	credentials, updated, err := s.deps.Config.TeamsCredentials(ctx)
	if err != nil {
		return err
	}
	if updated.Equal(s.configUpdatedAt) && s.deps.Bot.IsInitialized() {
		return nil
	}
	if credentials.Complete() {
		s.deps.Bot.Initialize(credentials)
	}
	s.configUpdatedAt = updated
	return nil
}

func (s *MicrosoftTeams) ReinitializeBot(credentials microsoftteams.Credentials, updated time.Time) {
	s.configMu.Lock()
	defer s.configMu.Unlock()
	s.deps.Bot.Initialize(credentials)
	s.configUpdatedAt = updated
}
