package service

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/auth"
)

type teamCityCredentials struct {
	InstanceURL string `json:"instanceUrl"`
	AccessToken string `json:"accessToken"`
}

type TeamCityBuildType struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type TeamCityProject struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	BuildTypes struct {
		BuildType []TeamCityBuildType `json:"buildType"`
	} `json:"buildTypes"`
}

// ListTeamCityProjects lists projects with their build configurations. A TeamCity failure reads
// as no projects.
func (l *Lookups) ListTeamCityProjects(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID) ([]TeamCityProject, error) {
	var credentials teamCityCredentials
	if _, err := l.connect(ctx, actor, models.AppTeamCity, connectionID, &credentials); err != nil {
		return nil, err
	}
	var body struct {
		Project []TeamCityProject `json:"project"`
	}
	target := trimTrailingSlash(credentials.InstanceURL) + "/app/rest/projects?fields=project(id,name,buildTypes(buildType(id,name)))"
	if err := l.doJSON(ctx, httpCall{URL: target, Headers: bearer(credentials.AccessToken)}, &body); err != nil || body.Project == nil {
		return []TeamCityProject{}, nil
	}
	return body.Project, nil
}
