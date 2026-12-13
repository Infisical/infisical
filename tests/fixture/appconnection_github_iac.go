package fixture

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/github"
	"github.com/Infisical/infisical/tests/fakes/oauth"
	"github.com/Infisical/infisical/tests/infra/fakenet"
	"github.com/google/uuid"
)

// GitHubIacAppConnection is an installation of the IaC GitHub App, connected the way the
// install callback does: with the code GitHub hands back and the installation's id.
var GitHubIacAppConnection = AppConnectionKind{
	App:  "github-iac",
	Host: github.Service.Host(),
	seed: func(tt *testing.T, adminURL, credential string) {
		tt.Helper()
		fakenet.Track(tt, adminURL, oauth.GitHub.Host(), credential)
		github.Open(tt, adminURL, credential).Seed(tt, github.AppInstalled())
	},
	create: func(ctx context.Context, c *api.ClientWithResponses, name, credential string) (uuid.UUID, error) {
		raw, err := GitHubIacAppConnectionBody(name, credential, github.InstallationIDString(credential))
		if err != nil {
			return uuid.Nil, err
		}
		res, err := c.CreateGitHubIacAppConnectionWithBodyWithResponse(ctx, "application/json", bytes.NewReader(raw))
		if err != nil {
			return uuid.Nil, err
		}
		if res.JSON200 == nil {
			return uuid.Nil, fmt.Errorf("creating the connection returned %d: %s", res.StatusCode(), res.Body)
		}
		return appConnectionID(res.Body, "github-iac")
	},
}

// GitHubIacAppConnectionBody is the create request, for a test that calls the route itself.
func GitHubIacAppConnectionBody(name, code, installationID string) ([]byte, error) {
	return json.Marshal(map[string]any{
		"name":        name,
		"method":      "github-app",
		"credentials": map[string]string{"code": code, "installationId": installationID},
	})
}
