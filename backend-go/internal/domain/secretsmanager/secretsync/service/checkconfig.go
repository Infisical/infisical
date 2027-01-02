package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/provider"
	"github.com/infisical/api/internal/platform/errutil"
)

// checkConnectionForConfig runs the destination's check of a config against the connection it will
// sync through (TS preSaveTransformDestinationConfig), revealing the connection only when asked.
func (s *Service) checkConnectionForConfig(ctx context.Context, d models.Destination, config map[string]any, connectionID uuid.UUID) error {
	def, ok := provider.Get(provider.Slug(d))
	if !ok || def.CheckConfig == nil {
		return nil
	}
	raw, err := json.Marshal(config)
	if err != nil {
		return fmt.Errorf("secretsync: encoding destination config: %w", err)
	}
	return def.CheckConfig(ctx, raw, func(ctx context.Context) (provider.Connection, error) {
		conn, err := s.deps.Credentials.Reveal(ctx, connectionID)
		var missing *provider.Error
		if errors.As(err, &missing) {
			return provider.Connection{}, errutil.NotFound("Connection with ID '%s' not found", connectionID)
		}
		return conn, err
	})
}
