package service

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/auth"
)

const terraformCloudAPIURL = "https://app.terraform.io"

type terraformCloudCredentials struct {
	APIToken string `json:"apiToken"`
}

type TerraformCloudVariableSet struct {
	ID          string
	Name        string
	Description *string
	Global      *bool
}

type TerraformCloudWorkspace struct {
	ID   string
	Name string
}

type TerraformCloudOrganization struct {
	ID           string
	Name         string
	VariableSets []TerraformCloudVariableSet
	Workspaces   []TerraformCloudWorkspace
}

type terraformCloudEntity struct {
	ID         string `json:"id"`
	Attributes struct {
		Name        string  `json:"name"`
		Description *string `json:"description"`
		Global      *bool   `json:"global"`
	} `json:"attributes"`
}

// ListTerraformCloudOrganizations lists every organization with its variable sets and workspaces.
// A failure listing organizations reads as none; a failure listing one organization's variable
// sets or workspaces leaves that list empty.
func (l *Lookups) ListTerraformCloudOrganizations(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID) ([]TerraformCloudOrganization, error) {
	var credentials terraformCloudCredentials
	if _, err := l.connect(ctx, actor, models.AppTerraformCloud, connectionID, &credentials); err != nil {
		return nil, err
	}
	base := terraformCloudAPIURL + "/api/v2/organizations"
	entities, err := l.terraformCloudPages(ctx, credentials.APIToken, base)
	if err != nil {
		l.logger.ErrorContext(ctx, "Failed to establish connection with Terraform Cloud", "error", err)
		return []TerraformCloudOrganization{}, nil
	}
	organizations := make([]TerraformCloudOrganization, 0, len(entities))
	for _, entity := range entities {
		organization := TerraformCloudOrganization{
			ID:           entity.ID,
			Name:         entity.Attributes.Name,
			VariableSets: []TerraformCloudVariableSet{},
			Workspaces:   []TerraformCloudWorkspace{},
		}
		if sets, err := l.terraformCloudPages(ctx, credentials.APIToken, base+"/"+entity.ID+"/varsets"); err == nil {
			for _, set := range sets {
				organization.VariableSets = append(organization.VariableSets, TerraformCloudVariableSet{
					ID: set.ID, Name: set.Attributes.Name, Description: set.Attributes.Description, Global: set.Attributes.Global,
				})
			}
		}
		if workspaces, err := l.terraformCloudPages(ctx, credentials.APIToken, base+"/"+entity.ID+"/workspaces"); err == nil {
			for _, workspace := range workspaces {
				organization.Workspaces = append(organization.Workspaces, TerraformCloudWorkspace{ID: workspace.ID, Name: workspace.Attributes.Name})
			}
		}
		organizations = append(organizations, organization)
	}
	return organizations, nil
}

func (l *Lookups) terraformCloudPages(ctx context.Context, token, first string) ([]terraformCloudEntity, error) {
	var entities []terraformCloudEntity
	for next := first; next != ""; {
		var page struct {
			Data  []terraformCloudEntity `json:"data"`
			Links struct {
				Next string `json:"next"`
			} `json:"links"`
		}
		if err := l.doJSON(ctx, httpCall{URL: next, Headers: bearer(token)}, &page); err != nil {
			return nil, err
		}
		entities = append(entities, page.Data...)
		next = page.Links.Next
	}
	return entities, nil
}
