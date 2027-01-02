package service

import (
	"context"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/auth"
)

type onePasswordCredentials struct {
	InstanceURL string `json:"instanceUrl"`
	APIToken    string `json:"apiToken"`
}

type OnePasswordVault struct {
	ID               string `json:"id"`
	Name             string `json:"name"`
	Type             string `json:"type"`
	Items            int    `json:"items"`
	AttributeVersion int    `json:"attributeVersion"`
	ContentVersion   int    `json:"contentVersion"`
	CreatedAt        string `json:"createdAt"`
	UpdatedAt        string `json:"updatedAt"`
}

func (l *Lookups) ListOnePasswordVaults(ctx context.Context, actor *auth.Identity, id uuid.UUID) ([]OnePasswordVault, error) {
	var credentials onePasswordCredentials
	if _, err := l.connect(ctx, actor, models.AppOnePass, id, &credentials); err != nil {
		return nil, err
	}
	vaults := []OnePasswordVault{}
	target := strings.TrimSuffix(credentials.InstanceURL, "/") + "/v1/vaults"
	headers := bearer(credentials.APIToken)
	headers["Accept"] = "application/json"
	if err := l.doJSON(ctx, httpCall{URL: target, Headers: headers}, &vaults); err != nil {
		l.logger.ErrorContext(ctx, "Failed to establish connection with 1Password", "error", err)
		return []OnePasswordVault{}, nil
	}
	if vaults == nil {
		return []OnePasswordVault{}, nil
	}
	return vaults, nil
}
