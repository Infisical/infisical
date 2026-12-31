package fixture

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"strconv"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/github"
	"github.com/Infisical/infisical/tests/fakes/oauth"
	"github.com/Infisical/infisical/tests/infra/fakenet"
	"github.com/google/uuid"
)

// GitHubRadarAppConnection is an installation of the Radar GitHub App, which secret scanning
// reads repositories and reports checks through, connected the way the install callback does.
var GitHubRadarAppConnection = AppConnectionKind{
	App:  "github-radar",
	Host: github.Service.Host(),
	seed: func(tt *testing.T, adminURL, credential string) {
		tt.Helper()
		fakenet.Track(tt, adminURL, oauth.GitHub.Host(), credential)
		github.Open(tt, adminURL, credential).Seed(tt, github.RadarInstalled())
	},
	create: func(ctx context.Context, c *api.ClientWithResponses, name, credential string) (uuid.UUID, error) {
		raw, err := json.Marshal(map[string]any{
			"name":   name,
			"method": "github-app",
			"credentials": map[string]string{
				"code":           credential,
				"installationId": strconv.FormatInt(github.RadarInstallationID(credential), 10),
			},
		})
		if err != nil {
			return uuid.Nil, err
		}
		res, err := c.CreateGitHubRadarAppConnectionWithBodyWithResponse(ctx, "application/json", bytes.NewReader(raw))
		if err != nil {
			return uuid.Nil, err
		}
		if res.JSON200 == nil {
			return uuid.Nil, fmt.Errorf("creating the connection returned %d: %s", res.StatusCode(), res.Body)
		}
		return appConnectionID(res.Body, "github-radar")
	},
}
