package registry

import (
	"net/url"
	"strings"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/platform/errutil"
)

func AssertGitHubHostAllowed(host string, cloud bool) error {
	host = strings.ToLower(strings.TrimSpace(host))
	if cloud && host != "" && host != "github.com" {
		return errutil.BadRequest("GitHub App and OAuth connections to a custom host (e.g. GitHub Enterprise Server) are only supported on self-hosted Infisical, where you can register your own GitHub App. To use a custom host, self-host Infisical — or use the Personal Access Token method on Infisical Cloud.")
	}
	return nil
}

func GitHubAppRegistration(r *models.GitHubManifestRecord, siteURL string) (manifest map[string]any, actionURL string) {
	permissions := map[string]string{
		"metadata": "read", "secrets": "write", "environments": "write", "actions": "read", "organization_secrets": "write",
		"dependabot_secrets": "write", "organization_dependabot_secrets": "write",
	}
	if r.InstanceType != models.GitHubServer {
		permissions["codespaces_secrets"] = "write"
		permissions["organization_codespaces_secrets"] = "write"
	}
	manifest = map[string]any{
		"name": r.Name, "url": siteURL, "redirect_url": siteURL + "/api/v1/github-apps/manifest/callback",
		"callback_urls": []string{siteURL + "/organization/app-connections/github/oauth/callback"},
		"description":   "Infisical GitHub App Connection", "public": false, "request_oauth_on_install": true,
		"default_permissions": permissions, "default_events": []string{},
	}
	host := r.GitHubHost
	if host == "" {
		host = "github.com"
	}
	path := "/settings/apps/new"
	if r.GitHubOrg != "" {
		path = "/organizations/" + githubPathSegment(r.GitHubOrg) + path
	}
	return manifest, "https://" + host + path
}

func githubPathSegment(value string) string {
	return strings.NewReplacer("+", "%20", "%21", "!", "%27", "'", "%28", "(", "%29", ")", "%2A", "*").Replace(url.QueryEscape(value))
}

type GitHubManifestSigner struct{ secret []byte }

func NewGitHubManifestSigner(secret string) *GitHubManifestSigner {
	return &GitHubManifestSigner{secret: []byte(secret)}
}

type manifestClaims struct {
	jwt.RegisteredClaims
	OrgID         uuid.UUID                 `json:"orgId"`
	ProjectID     *string                   `json:"projectId"`
	ActorID       string                    `json:"actorId"`
	ActorType     string                    `json:"actorType"`
	AuthMethod    *string                   `json:"authMethod"`
	Name          string                    `json:"name"`
	InstanceType  models.GitHubInstanceType `json:"instanceType"`
	GitHubOrg     string                    `json:"githubOrg"`
	GitHubHost    string                    `json:"githubHost"`
	GatewayID     *uuid.UUID                `json:"gatewayId"`
	GatewayPoolID *uuid.UUID                `json:"gatewayPoolId"`
	InstallState  string                    `json:"installState"`
}

func (s *GitHubManifestSigner) Sign(state *models.GitHubManifestState) (string, error) {
	r := state.Record()
	now := time.Now()
	var projectID *string
	if r.Scope.ProjectID != "" {
		projectID = &r.Scope.ProjectID
	}
	claims := &manifestClaims{
		RegisteredClaims: jwt.RegisteredClaims{ID: r.ID.String(), IssuedAt: jwt.NewNumericDate(now), ExpiresAt: jwt.NewNumericDate(now.Add(models.GitHubManifestTTL))},
		OrgID:            r.Scope.OrgID, ProjectID: projectID, ActorID: r.ActorID, ActorType: r.ActorType, AuthMethod: r.AuthMethod, Name: r.Name,
		InstanceType: r.InstanceType, GitHubOrg: r.GitHubOrg, GitHubHost: r.GitHubHost, GatewayID: r.GatewayID, GatewayPoolID: r.GatewayPoolID,
		InstallState: r.InstallState,
	}
	return jwt.NewWithClaims(jwt.SigningMethodHS256, claims).SignedString(s.secret)
}

func (s *GitHubManifestSigner) Verify(token string) (models.GitHubManifestState, error) {
	claims := &manifestClaims{}
	_, err := jwt.ParseWithClaims(token, claims, func(*jwt.Token) (any, error) {
		return s.secret, nil
	}, jwt.WithValidMethods([]string{jwt.SigningMethodHS256.Alg()}), jwt.WithExpirationRequired())
	if err != nil || claims.OrgID == uuid.Nil || claims.ActorID == "" || claims.Name == "" || claims.InstallState == "" ||
		(claims.InstanceType != models.GitHubCloud && claims.InstanceType != models.GitHubServer) {
		return models.GitHubManifestState{}, models.InvalidGitHubManifestState()
	}
	id, err := uuid.Parse(claims.ID)
	if err != nil {
		return models.GitHubManifestState{}, models.InvalidGitHubManifestState()
	}
	scope := models.Scope{OrgID: claims.OrgID}
	if claims.ProjectID != nil {
		scope.ProjectID = *claims.ProjectID
	}
	return models.RestoreGitHubManifestState(&models.GitHubManifestRecord{
		ID: id, Scope: scope, ActorID: claims.ActorID, ActorType: claims.ActorType, AuthMethod: claims.AuthMethod, Name: claims.Name,
		InstanceType: claims.InstanceType, GitHubOrg: claims.GitHubOrg, GitHubHost: claims.GitHubHost, GatewayID: claims.GatewayID,
		GatewayPoolID: claims.GatewayPoolID, InstallState: claims.InstallState,
	}, claims.ExpiresAt.Time)
}
