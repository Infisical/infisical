package service

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/auth"
)

type octopusDeployCredentials struct {
	InstanceURL string `json:"instanceUrl"`
	APIKey      string `json:"apiKey"`
}

func (c octopusDeployCredentials) call(path string) httpCall {
	return httpCall{
		URL: trimTrailingSlash(c.InstanceURL) + path,
		Headers: map[string]string{
			"X-Octopus-ApiKey": c.APIKey,
			"X-NuGet-ApiKey":   c.APIKey,
			"Accept":           "application/json",
		},
	}
}

type OctopusDeploySpace struct {
	ID        string `json:"Id"`
	Name      string `json:"Name"`
	Slug      string `json:"Slug"`
	IsDefault bool   `json:"IsDefault"`
}

type OctopusDeployProject struct {
	ID   string `json:"Id"`
	Name string `json:"Name"`
	Slug string `json:"Slug"`
}

type OctopusDeployScopeValue struct {
	ID   string `json:"Id"`
	Name string `json:"Name"`
}

// OctopusDeployScopeValues are what a project's variables can be scoped to.
type OctopusDeployScopeValues struct {
	Environments []OctopusDeployScopeValue `json:"Environments"`
	Roles        []OctopusDeployScopeValue `json:"Roles"`
	Machines     []OctopusDeployScopeValue `json:"Machines"`
	Processes    []OctopusDeployScopeValue `json:"Processes"`
	Actions      []OctopusDeployScopeValue `json:"Actions"`
	Channels     []OctopusDeployScopeValue `json:"Channels"`
}

// ListOctopusDeploySpaces lists the instance's spaces. An Octopus Deploy failure reads as none.
func (l *Lookups) ListOctopusDeploySpaces(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID) ([]OctopusDeploySpace, error) {
	var credentials octopusDeployCredentials
	if _, err := l.connect(ctx, actor, models.AppOctopusDeploy, connectionID, &credentials); err != nil {
		return nil, err
	}
	spaces := []OctopusDeploySpace{}
	if err := l.doJSON(ctx, credentials.call("/api/spaces/all"), &spaces); err != nil {
		l.logger.ErrorContext(ctx, "Failed to list Octopus Deploy spaces", "error", err, "connectionId", connectionID)
		return []OctopusDeploySpace{}, nil
	}
	return spaces, nil
}

// ListOctopusDeployProjects lists a space's projects. An Octopus Deploy failure reads as none.
func (l *Lookups) ListOctopusDeployProjects(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID, spaceID string) ([]OctopusDeployProject, error) {
	var credentials octopusDeployCredentials
	if _, err := l.connect(ctx, actor, models.AppOctopusDeploy, connectionID, &credentials); err != nil {
		return nil, err
	}
	projects := []OctopusDeployProject{}
	if err := l.doJSON(ctx, credentials.call("/api/"+spaceID+"/projects/all"), &projects); err != nil {
		l.logger.ErrorContext(ctx, "Failed to list Octopus Deploy projects", "error", err, "connectionId", connectionID, "spaceId", spaceID)
		return []OctopusDeployProject{}, nil
	}
	return projects, nil
}

// OctopusDeployScopeValues returns nil when Octopus Deploy could not provide them.
func (l *Lookups) OctopusDeployScopeValues(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID, spaceID, projectID string) (*OctopusDeployScopeValues, error) {
	var credentials octopusDeployCredentials
	if _, err := l.connect(ctx, actor, models.AppOctopusDeploy, connectionID, &credentials); err != nil {
		return nil, err
	}
	var body struct {
		ScopeValues *OctopusDeployScopeValues `json:"ScopeValues"`
	}
	err := l.doJSON(ctx, credentials.call("/api/"+spaceID+"/projects/"+projectID+"/variables"), &body)
	if err != nil || body.ScopeValues == nil {
		l.logger.ErrorContext(ctx, "Failed to get Octopus Deploy scope values", "error", err,
			"connectionId", connectionID, "spaceId", spaceID, "projectId", projectID)
		return nil, nil
	}
	return body.ScopeValues, nil
}
