package fixture

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/vercel"
	"github.com/google/uuid"
)

// VercelAPITokenAppConnection is a Vercel App Connection over an API token, the only
// method Vercel connections have. Creating it calls GET /v2/user on api.vercel.com,
// which the fake answers, so a working connection also proves interception.
var VercelAPITokenAppConnection = AppConnectionKind{
	App:    "vercel",
	Host:   vercel.Service.Host(),
	create: createVercelAPITokenAppConnection,
}

func createVercelAPITokenAppConnection(ctx context.Context, c *api.ClientWithResponses, name, credential string) (uuid.UUID, error) {
	raw, err := VercelAPITokenAppConnectionBody(name, credential)
	if err != nil {
		return uuid.Nil, err
	}
	res, err := c.CreateVercelAppConnectionWithBodyWithResponse(ctx, "application/json", bytes.NewReader(raw))
	if err != nil {
		return uuid.Nil, err
	}
	if res.JSON200 == nil {
		return uuid.Nil, fmt.Errorf("creating the connection returned %d: %s", res.StatusCode(), res.Body)
	}
	return appConnectionID(res.Body, "vercel")
}

// VercelAPITokenAppConnectionBody is the create request, for a test that calls the route
// itself. Vercel connections have no host setting, so the client always calls
// api.vercel.com.
func VercelAPITokenAppConnectionBody(name, token string) ([]byte, error) {
	return json.Marshal(map[string]any{
		"name":        name,
		"method":      "api-token",
		"credentials": map[string]any{"apiToken": token},
	})
}
