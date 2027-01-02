package models

import (
	"slices"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// Record is an integration as stored: exactly one of Slack and MicrosoftTeams is set, matching Provider.
type Record struct {
	ID             string
	OrgID          string
	Slug           string
	Description    *string
	Status         Status
	Provider       Provider
	Slack          *SlackInstallation
	MicrosoftTeams *MicrosoftTeamsInstallation
}

// WorkflowIntegration is an organization's install of a chat app. Stored across
// workflow_integrations and the provider's own table, which share the ID.
type WorkflowIntegration struct {
	rec Record
}

// NewSlack starts installed: a Slack install is complete when Slack redirects back.
func NewSlack(orgID, slug string, description *string, installation SlackInstallation) *WorkflowIntegration {
	installation.BotScopes = slices.Clone(installation.BotScopes)
	return &WorkflowIntegration{rec: Record{
		ID: uuid.NewString(), OrgID: orgID, Slug: slug, Description: description,
		Status: StatusInstalled, Provider: ProviderSlack, Slack: &installation,
	}}
}

// NewMicrosoftTeams starts pending: it is installed only once the bot is in the tenant, which an
// admin may do later.
func NewMicrosoftTeams(orgID, slug string, description *string, tenantID string) *WorkflowIntegration {
	return &WorkflowIntegration{rec: Record{
		ID: uuid.NewString(), OrgID: orgID, Slug: slug, Description: description,
		Status: StatusPending, Provider: ProviderMicrosoftTeams, MicrosoftTeams: &MicrosoftTeamsInstallation{TenantID: tenantID},
	}}
}

func Restore(rec Record) *WorkflowIntegration {
	return (&WorkflowIntegration{rec: rec}).clone()
}

func (w *WorkflowIntegration) clone() *WorkflowIntegration {
	rec := w.rec
	if rec.Slack != nil {
		slack := *rec.Slack
		slack.BotScopes = slices.Clone(slack.BotScopes)
		rec.Slack = &slack
	}
	if rec.MicrosoftTeams != nil {
		teams := *rec.MicrosoftTeams
		rec.MicrosoftTeams = &teams
	}
	return &WorkflowIntegration{rec: rec}
}

// Record is a copy of the stored fields.
func (w *WorkflowIntegration) Record() Record { return w.clone().rec }

func (w *WorkflowIntegration) ID() string           { return w.rec.ID }
func (w *WorkflowIntegration) OrgID() string        { return w.rec.OrgID }
func (w *WorkflowIntegration) Slug() string         { return w.rec.Slug }
func (w *WorkflowIntegration) Description() *string { return w.rec.Description }
func (w *WorkflowIntegration) Status() Status       { return w.rec.Status }
func (w *WorkflowIntegration) Provider() Provider   { return w.rec.Provider }

// Rename leaves a nil field as it is.
func (w *WorkflowIntegration) Rename(slug, description *string) {
	if slug != nil {
		w.rec.Slug = *slug
	}
	if description != nil {
		w.rec.Description = description
	}
}

func (w *WorkflowIntegration) IsInstalled() bool { return w.rec.Status == StatusInstalled }
func (w *WorkflowIntegration) MarkInstalled()    { w.rec.Status = StatusInstalled }
func (w *WorkflowIntegration) MarkPending()      { w.rec.Status = StatusPending }

func (w *WorkflowIntegration) IsProvider(provider Provider) bool { return w.rec.Provider == provider }

// BelongsTo takes an empty provider to mean any.
func (w *WorkflowIntegration) BelongsTo(orgID string, provider Provider) bool {
	return w.rec.OrgID == orgID && (provider == "" || w.IsProvider(provider))
}

func (w *WorkflowIntegration) AssertProvider(provider Provider) error {
	if w.rec.Provider != provider {
		return errutil.BadRequest("Workflow integration with ID '%s' is a %s integration, not a %s integration",
			w.rec.ID, w.rec.Provider.displayName(), provider.displayName())
	}
	return nil
}

func (w *WorkflowIntegration) SlackInstallation() (SlackInstallation, error) {
	if err := w.AssertProvider(ProviderSlack); err != nil {
		return SlackInstallation{}, err
	}
	return *w.clone().rec.Slack, nil
}

func (w *WorkflowIntegration) MicrosoftTeamsInstallation() (MicrosoftTeamsInstallation, error) {
	if err := w.AssertProvider(ProviderMicrosoftTeams); err != nil {
		return MicrosoftTeamsInstallation{}, err
	}
	return *w.rec.MicrosoftTeams, nil
}

// ReinstallSlack keeps the slash command setting for a reinstall into the same workspace; another
// workspace starts with it off.
func (w *WorkflowIntegration) ReinstallSlack(installation SlackInstallation) error {
	if err := w.AssertProvider(ProviderSlack); err != nil {
		return err
	}
	installation.BotScopes = slices.Clone(installation.BotScopes)
	installation.SlashCommandsEnabled = w.rec.Slack.TeamID == installation.TeamID && w.rec.Slack.SlashCommandsEnabled
	w.rec.Slack = &installation
	return nil
}

func (w *WorkflowIntegration) ChangeSlashCommands(enabled bool) error {
	if err := w.AssertProvider(ProviderSlack); err != nil {
		return err
	}
	if enabled && !w.rec.Slack.CanReceiveCommands() {
		return errutil.BadRequest(
			"Reconnect this Slack integration to turn on slash commands. It was installed before Infisical asked Slack for the commands permission.")
	}
	w.rec.Slack.SlashCommandsEnabled = enabled
	return nil
}

func (w *WorkflowIntegration) ChangeMicrosoftTeamsInstallation(change func(MicrosoftTeamsInstallation) MicrosoftTeamsInstallation) error {
	if err := w.AssertProvider(ProviderMicrosoftTeams); err != nil {
		return err
	}
	changed := change(*w.rec.MicrosoftTeams)
	w.rec.MicrosoftTeams = &changed
	return nil
}
