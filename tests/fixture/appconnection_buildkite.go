package fixture

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/buildkite"
	"github.com/google/uuid"
)

// BuildkiteAPITokenAppConnection is a Buildkite App Connection over an API access token,
// the only method Buildkite connections have. Creating it calls GET /v2/access-token on
// api.buildkite.com, which the fake answers, so a working connection also proves
// interception.
var BuildkiteAPITokenAppConnection = AppConnectionKind{
	App:    "buildkite",
	Host:   buildkite.Service.Host(),
	create: createBuildkiteAPITokenAppConnection,
}

// BuildkiteAPITokenAppConnectionBody is the create request for a connection over token,
// for a test about creating the connection itself.
func BuildkiteAPITokenAppConnectionBody(name, token string) ([]byte, error) {
	return json.Marshal(map[string]any{
		"name":        name,
		"method":      "api-token",
		"credentials": map[string]any{"apiToken": token},
	})
}

func createBuildkiteAPITokenAppConnection(ctx context.Context, c *api.ClientWithResponses, name, credential string) (uuid.UUID, error) {
	raw, err := BuildkiteAPITokenAppConnectionBody(name, credential)
	if err != nil {
		return uuid.Nil, err
	}
	res, err := c.CreateBuildkiteAppConnectionWithBodyWithResponse(ctx, "application/json", bytes.NewReader(raw))
	if err != nil {
		return uuid.Nil, err
	}
	if res.JSON200 == nil {
		return uuid.Nil, fmt.Errorf("creating the connection returned %d: %s", res.StatusCode(), res.Body)
	}
	return appConnectionID(res.Body, "buildkite")
}
