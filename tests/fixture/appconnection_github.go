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

// GitHubPATAppConnection is a GitHub App Connection over a personal access token.
var GitHubPATAppConnection = AppConnectionKind{
	App:    "github",
	Host:   github.Service.Host(),
	create: createGitHubPATAppConnection,
}

func createGitHubPATAppConnection(ctx context.Context, c *api.ClientWithResponses, name, credential string) (uuid.UUID, error) {
	raw, err := GitHubPATAppConnectionBody(name, credential)
	if err != nil {
		return uuid.Nil, err
	}
	res, err := c.CreateGitHubAppConnectionWithBodyWithResponse(ctx, "application/json", bytes.NewReader(raw))
	if err != nil {
		return uuid.Nil, err
	}
	if res.JSON200 == nil {
		return uuid.Nil, fmt.Errorf("creating the connection returned %d: %s", res.StatusCode(), res.Body)
	}
	conn, err := res.JSON200.AppConnection.AsCreateGitHubAppConnection200JSONResponseBodyAppConnection0()
	if err != nil {
		return uuid.Nil, err
	}
	return conn.Id, nil
}

// GitHubPATAppConnectionBody is the create request, for a test that calls the route
// itself.
//
// Host and instanceType are both left unset, which is what pins the call to
// api.github.com. Setting host would point the client straight at fakenet, and the
// test would prove nothing about interception.
//
// Returned as bytes because oapi-codegen declares the request-body type as a defined
// type over the union struct, and a defined type does not inherit MarshalJSON, so the
// typed body would serialise as {}.
func GitHubPATAppConnectionBody(name, token string) ([]byte, error) {
	var creds api.CreateGitHubAppConnectionJSONBody_2_Credentials
	if err := creds.FromCreateGitHubAppConnectionJSONBody2Credentials1(
		api.CreateGitHubAppConnectionJSONBody2Credentials1{PersonalAccessToken: token}); err != nil {
		return nil, err
	}

	var body api.CreateGitHubAppConnectionJSONBody
	if err := body.FromCreateGitHubAppConnectionJSONBody2(api.CreateGitHubAppConnectionJSONBody2{
		Method:      api.CreateGitHubAppConnectionJSONBody2MethodPat,
		Credentials: creds,
	}); err != nil {
		return nil, err
	}
	body.Name = name
	return json.Marshal(body)
}

// GitHubAppConnectionWith connects a personal installation through the same callback as the dashboard.
func GitHubAppConnectionWith(seeds ...any) AppConnectionKind {
	return AppConnectionKind{
		App: "github", Host: github.Service.Host(),
		seed: func(tt *testing.T, adminURL, credential string) {
			tt.Helper()
			fakenet.Track(tt, adminURL, oauth.GitHub.Host(), credential)
			gh := github.Open(tt, adminURL, credential)
			gh.Seed(tt, github.Account{Installed: true, PersonalApp: true})
			for _, seed := range seeds {
				gh.Seed(tt, seed)
			}
		},
		create: func(ctx context.Context, c *api.ClientWithResponses, name, credential string) (uuid.UUID, error) {
			var creds api.CreateGitHubAppConnectionJSONBody_0_Credentials
			if err := creds.FromCreateGitHubAppConnectionJSONBody0Credentials1(api.CreateGitHubAppConnectionJSONBody0Credentials1{
				Code: credential, InstallationId: github.InstallationIDString(credential),
			}); err != nil {
				return uuid.Nil, err
			}
			var body api.CreateGitHubAppConnectionJSONBody
			if err := body.FromCreateGitHubAppConnectionJSONBody0(api.CreateGitHubAppConnectionJSONBody0{
				Method: api.CreateGitHubAppConnectionJSONBody0MethodGithubApp, Credentials: creds,
			}); err != nil {
				return uuid.Nil, err
			}
			body.Name = name
			raw, err := json.Marshal(body)
			if err != nil {
				return uuid.Nil, err
			}
			res, err := c.CreateGitHubAppConnectionWithBodyWithResponse(ctx, "application/json", bytes.NewReader(raw))
			if err != nil {
				return uuid.Nil, err
			}
			if res.JSON200 == nil {
				return uuid.Nil, fmt.Errorf("creating the GitHub App connection returned %d: %s", res.StatusCode(), res.Body)
			}
			return appConnectionID(res.Body, "github")
		},
	}
}
