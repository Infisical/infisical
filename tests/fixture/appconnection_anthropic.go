package fixture

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/anthropic"
	"github.com/google/uuid"
)

// AnthropicAPIKeyAppConnection is an Anthropic App Connection over an API key, the only
// method Anthropic connections have. Creating it calls GET /v1/models on
// api.anthropic.com, which the fake answers.
var AnthropicAPIKeyAppConnection = AppConnectionKind{
	App:    "anthropic",
	Host:   anthropic.Service.Host(),
	create: createAnthropicAPIKeyAppConnection,
}

func createAnthropicAPIKeyAppConnection(ctx context.Context, c *api.ClientWithResponses, name, credential string) (uuid.UUID, error) {
	raw, err := json.Marshal(map[string]any{
		"name":        name,
		"method":      "api-key",
		"credentials": map[string]any{"apiKey": credential},
	})
	if err != nil {
		return uuid.Nil, err
	}
	res, err := c.CreateAnthropicAppConnectionWithBodyWithResponse(ctx, "application/json", bytes.NewReader(raw))
	if err != nil {
		return uuid.Nil, err
	}
	if res.JSON200 == nil {
		return uuid.Nil, fmt.Errorf("creating the connection returned %d: %s", res.StatusCode(), res.Body)
	}
	return appConnectionID(res.Body, "anthropic")
}
