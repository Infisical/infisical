package registry

import (
	"context"
	"encoding/json"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
)

type InitialRotation struct {
	Config      json.RawMessage
	Generated   [models.GeneratedCredentialSlots]json.RawMessage
	Credentials models.Credentials
	AfterCommit func(context.Context) error
}

type RotationProvider interface {
	IssueInitial(ctx context.Context, credentials models.Credentials, interval int) (*InitialRotation, error)
	Issue(ctx context.Context, config json.RawMessage, credentials models.Credentials, interval, slot int) (json.RawMessage, models.Credentials, error)
	Revoke(ctx context.Context, config, generated json.RawMessage, credentials models.Credentials) error
}

type RotationProviderFactory func(*models.AppConnection) RotationProvider
