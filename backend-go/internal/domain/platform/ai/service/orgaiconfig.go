package service

import (
	"context"

	"github.com/infisical/api/internal/domain/platform/ai/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// OrgAiConfig is the permission-checked admin side behind /api/v1/organization/ai-config.
type OrgAiConfig struct{ deps *Deps }

func NewOrgAiConfig(deps *Deps) *OrgAiConfig { return &OrgAiConfig{deps: deps} }

// Get needs Settings Read. Nil when AI is off.
func (s *OrgAiConfig) Get(ctx context.Context, actor *auth.Identity) (*models.OrgAiConfig, error) {
	if err := s.deps.Permission.AssertSettings(ctx, actor, SettingsRead); err != nil {
		return nil, err
	}
	return findOrgAiModel(ctx, s.deps, actor.OrgID.String())
}

type UpdateInput struct {
	// ConnectionID empty turns AI off.
	ConnectionID string
	Model        string
}

// Update needs Settings Edit, and Connect on the connection.
func (s *OrgAiConfig) Update(ctx context.Context, actor *auth.Identity, in UpdateInput) (*models.OrgAiConfig, error) {
	if err := s.deps.Permission.AssertSettings(ctx, actor, SettingsEdit); err != nil {
		return nil, err
	}
	orgID := actor.OrgID.String()
	if in.ConnectionID == "" {
		return nil, s.deps.Organizations.UpdateAiSettings(ctx, orgID, nil)
	}
	if err := models.AssertModelChosen(in.Model); err != nil {
		return nil, err
	}

	existing, err := s.deps.Connections.FindByID(ctx, in.ConnectionID)
	if err != nil {
		return nil, err
	}
	if err := models.AssertUsableConnection(in.ConnectionID, existing, orgID); err != nil {
		return nil, err
	}
	connection, err := s.deps.Connections.Connect(ctx, in.ConnectionID, actor)
	if err != nil {
		return nil, err
	}

	offered, err := s.deps.ModelClient.ListModels(ctx, connection)
	if err != nil {
		return nil, errutil.BadRequest("Couldn't check the model with Anthropic: %s", s.deps.ModelClient.DescribeError(err).Message)
	}
	config, err := models.Choose(in.ConnectionID, connection.Name, in.Model, offered)
	if err != nil {
		return nil, err
	}
	settings := config.Settings()
	if err := s.deps.Organizations.UpdateAiSettings(ctx, orgID, &settings); err != nil {
		return nil, err
	}
	return config, nil
}
