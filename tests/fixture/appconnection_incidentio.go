package fixture

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/incidentio"
	"github.com/google/uuid"
)

// IncidentIoAPIKeyAppConnection is an incident.io App Connection over an API key, the
// only method incident.io connections have. Creating it calls GET /v2/schedules on
// api.incident.io, which the fake answers.
var IncidentIoAPIKeyAppConnection = AppConnectionKind{
	App:    "incident-io",
	Host:   incidentio.Service.Host(),
	create: createIncidentIoAPIKeyAppConnection,
}

func createIncidentIoAPIKeyAppConnection(ctx context.Context, c *api.ClientWithResponses, name, credential string) (uuid.UUID, error) {
	raw, err := json.Marshal(map[string]any{
		"name":        name,
		"method":      "api-key",
		"credentials": map[string]any{"apiKey": credential},
	})
	if err != nil {
		return uuid.Nil, err
	}
	res, err := c.CreateIncidentIoAppConnectionWithBodyWithResponse(ctx, "application/json", bytes.NewReader(raw))
	if err != nil {
		return uuid.Nil, err
	}
	if res.JSON200 == nil {
		return uuid.Nil, fmt.Errorf("creating the connection returned %d: %s", res.StatusCode(), res.Body)
	}
	return appConnectionID(res.Body, "incident-io")
}
