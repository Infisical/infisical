package service

import (
	"context"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	telemetrymodels "github.com/infisical/api/internal/domain/platform/telemetry/models"
	"github.com/infisical/api/internal/platform/auth"
)

func (s *Service) RecordChange(ctx context.Context, actor *auth.Identity, event telemetrymodels.Event, connection *models.Revealed) {
	if s.deps.Telemetry == nil {
		return
	}
	properties := map[string]any{"appConnectionId": connection.ID.String(), "app": string(connection.App)}
	if event == telemetrymodels.EventAppConnectionCreated {
		properties["method"] = connection.Method
	}
	s.deps.Telemetry.Record(ctx, actor, event, properties)
}
