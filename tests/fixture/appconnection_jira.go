package fixture

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/jira"
	"github.com/google/uuid"
)

// JiraAPITokenAppConnection is a Jira Cloud App Connection over an account email and API
// token. Creating it calls GET /rest/api/3/myself on the site, which the fake answers.
//
// Like ServiceNow, a Jira site is the customer's own, so the instance URL names the
// fake's atlassian.net site and reaches it through fakenet's DNS and CA.
var JiraAPITokenAppConnection = AppConnectionKind{
	App:    "jira",
	Host:   jira.Service.Host(),
	create: createJiraAPITokenAppConnection,
}

func createJiraAPITokenAppConnection(ctx context.Context, c *api.ClientWithResponses, name, credential string) (uuid.UUID, error) {
	raw, err := json.Marshal(map[string]any{
		"name":   name,
		"method": "api-token",
		"credentials": map[string]any{
			"instanceUrl": "https://" + jira.Service.Host(),
			"email":       "harness@harness.test",
			"apiToken":    credential,
		},
	})
	if err != nil {
		return uuid.Nil, err
	}
	res, err := c.CreateJiraAppConnectionWithBodyWithResponse(ctx, "application/json", bytes.NewReader(raw))
	if err != nil {
		return uuid.Nil, err
	}
	if res.JSON200 == nil {
		return uuid.Nil, fmt.Errorf("creating the connection returned %d: %s", res.StatusCode(), res.Body)
	}
	return appConnectionID(res.Body, "jira")
}
