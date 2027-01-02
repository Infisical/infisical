// Package service is the organization's AI model: the admin-side config behind the router, and the
// judge and structured-output calls AI features make. Spec: backend/src/domains/platform/ai/ce/services.
package service

import (
	"context"
	"time"

	"github.com/infisical/api/internal/domain/platform/ai/anthropic"
	"github.com/infisical/api/internal/domain/platform/ai/models"
	"github.com/infisical/api/internal/platform/auth"
)

type SettingsAction string

const (
	SettingsRead SettingsAction = "read"
	SettingsEdit SettingsAction = "edit"
)

// Permission checks the actor's organization permission on the Settings subject.
type Permission interface {
	AssertSettings(ctx context.Context, actor *auth.Identity, action SettingsAction) error
}

// Organizations owns the AI columns of the organization row.
type Organizations interface {
	// FindAiSettings returns nil when the organization does not exist.
	FindAiSettings(ctx context.Context, orgID string) (*models.Settings, error)
	// UpdateAiSettings clears both columns when settings is nil.
	UpdateAiSettings(ctx context.Context, orgID string, settings *models.Settings) error
}

// AnthropicConnection is a decrypted Anthropic app connection.
type AnthropicConnection struct {
	ID     string
	Name   string
	APIKey string
}

// Connections is the App Connections access service.
type Connections interface {
	// FindByID returns nil when there is no such connection. Nothing is decrypted.
	FindByID(ctx context.Context, connectionID string) (*models.Connection, error)
	// Connect checks the actor's Connect permission on the Anthropic connection and decrypts it.
	Connect(ctx context.Context, connectionID string, actor *auth.Identity) (*AnthropicConnection, error)
	// Reveal decrypts without a permission check; nil when the connection is gone.
	Reveal(ctx context.Context, connectionID string) (*AnthropicConnection, error)
}

// ModelCallError is what gets logged about a failed call. Message is also shown to the user.
type ModelCallError struct {
	Message string
	Code    string
	Status  int
}

type ModelClient interface {
	ListModels(ctx context.Context, connection *AnthropicConnection) ([]string, error)
	CreateMessage(ctx context.Context, connection *AnthropicConnection, body *anthropic.MessageRequest, timeout time.Duration) (*anthropic.MessageResponse, error)
	DescribeError(err error) ModelCallError
}

type Deps struct {
	Permission    Permission
	Organizations Organizations
	Connections   Connections
	ModelClient   ModelClient
	Now           func() time.Time
}

// findOrgAiModel has no permission check. Nil when AI is off or its connection stopped working.
func findOrgAiModel(ctx context.Context, deps *Deps, orgID string) (*models.OrgAiConfig, error) {
	settings, err := deps.Organizations.FindAiSettings(ctx, orgID)
	if err != nil {
		return nil, err
	}
	var connection *models.Connection
	if connectionID := models.ConnectionIDToLoad(settings); connectionID != "" {
		if connection, err = deps.Connections.FindByID(ctx, connectionID); err != nil {
			return nil, err
		}
	}
	return models.Resolve(orgID, settings, connection), nil
}
