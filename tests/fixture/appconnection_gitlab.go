package fixture

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/gitlab"
	"github.com/google/uuid"
)

// GitLabAccessTokenAppConnection is a GitLab App Connection over a personal access token,
// to a self-managed GitLab named by the connection's instance URL.
var GitLabAccessTokenAppConnection = AppConnectionKind{
	App:    "gitlab",
	Host:   gitlab.Service.Host(),
	create: createGitLabAccessTokenAppConnection,
}

func createGitLabAccessTokenAppConnection(ctx context.Context, c *api.ClientWithResponses, name, credential string) (uuid.UUID, error) {
	raw, err := json.Marshal(map[string]any{
		"name":   name,
		"method": "access-token",
		"credentials": map[string]any{
			"accessToken":     credential,
			"accessTokenType": "personal",
			"instanceUrl":     "https://" + gitlab.Service.Host(),
		},
	})
	if err != nil {
		return uuid.Nil, err
	}
	res, err := c.CreateGitLabAppConnectionWithBodyWithResponse(ctx, "application/json", bytes.NewReader(raw))
	if err != nil {
		return uuid.Nil, err
	}
	if res.JSON200 == nil {
		return uuid.Nil, fmt.Errorf("creating the connection returned %d: %s", res.StatusCode(), res.Body)
	}
	return appConnectionID(res.Body, "gitlab")
}
