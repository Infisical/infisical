// Package models holds the organization's AI model choice and the wrapper for data the model must not
// treat as instructions. Spec: backend/src/domains/platform/ai/ce/models.
package models

import (
	"slices"

	"github.com/infisical/api/internal/platform/errutil"
)

// AnthropicApp is the app connection provider an organization's AI model runs on.
const AnthropicApp = "anthropic"

// Settings are the AI columns of an organization. AI is on only when both are set.
type Settings struct {
	ConnectionID string
	Model        string
}

func (s *Settings) chosen() bool { return s != nil && s.ConnectionID != "" && s.Model != "" }

// Connection is what the AI domain reads about an app connection before using it.
type Connection struct {
	ID        string
	Name      string
	OrgID     string
	App       string
	ProjectID string
}

// OrgAiConfig is an organization-level Anthropic connection plus a model it offers.
type OrgAiConfig struct {
	ConnectionID   string
	ConnectionName string
	Model          string
}

// ConnectionIDToLoad is empty when AI is off.
func ConnectionIDToLoad(settings *Settings) string {
	if !settings.chosen() {
		return ""
	}
	return settings.ConnectionID
}

// Resolve returns nil when AI is off, or the saved connection is gone, in another org, or not Anthropic.
func Resolve(orgID string, settings *Settings, connection *Connection) *OrgAiConfig {
	if !settings.chosen() || connection == nil || connection.OrgID != orgID || connection.App != AnthropicApp {
		return nil
	}
	return &OrgAiConfig{ConnectionID: connection.ID, ConnectionName: connection.Name, Model: settings.Model}
}

func AssertModelChosen(model string) error {
	if model == "" {
		return errutil.BadRequest("Choose a model for the AI connection")
	}
	return nil
}

func AssertUsableConnection(connectionID string, connection *Connection, orgID string) error {
	if connection == nil || connection.OrgID != orgID {
		return errutil.NotFound("Could not find App Connection with ID '%s'", connectionID)
	}
	if connection.ProjectID != "" {
		return errutil.BadRequest(
			"App Connection '%s' belongs to a project. The organization's AI model needs an organization-level Anthropic connection.",
			connection.Name)
	}
	return nil
}

// Choose refuses a model the connection's Anthropic account does not offer.
func Choose(connectionID, connectionName, model string, offeredModelIDs []string) (*OrgAiConfig, error) {
	if !slices.Contains(offeredModelIDs, model) {
		return nil, errutil.BadRequest("Anthropic connection '%s' doesn't have access to model '%s'", connectionName, model)
	}
	return &OrgAiConfig{ConnectionID: connectionID, ConnectionName: connectionName, Model: model}, nil
}

func (c *OrgAiConfig) Settings() Settings {
	return Settings{ConnectionID: c.ConnectionID, Model: c.Model}
}
