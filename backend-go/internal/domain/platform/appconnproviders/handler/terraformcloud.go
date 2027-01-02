package handler

import (
	"context"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type terraformCloudVariableSet struct {
	ID          string  `json:"id"`
	Name        string  `json:"name"`
	Description *string `json:"description,omitempty"`
	Global      *bool   `json:"global,omitempty"`
}

type terraformCloudOrganization struct {
	ID           string                      `json:"id"`
	Name         string                      `json:"name"`
	VariableSets []terraformCloudVariableSet `json:"variableSets"`
	Workspaces   []idName                    `json:"workspaces"`
}

func (h *Handler) registerTerraformCloud(r *route.Router) {
	lookup(r, "/{connectionId}/organizations", "listTerraformCloudWorkspaces", sessionAuth(),
		func(ctx context.Context, actor *auth.Identity, req *connectionReq) (*[]terraformCloudOrganization, error) {
			organizations, err := h.lookups.ListTerraformCloudOrganizations(ctx, actor, connectionID(req.ConnectionID))
			if err != nil {
				return nil, err
			}
			res := make([]terraformCloudOrganization, 0, len(organizations))
			for _, organization := range organizations {
				item := terraformCloudOrganization{
					ID:           organization.ID,
					Name:         organization.Name,
					VariableSets: make([]terraformCloudVariableSet, 0, len(organization.VariableSets)),
					Workspaces:   make([]idName, 0, len(organization.Workspaces)),
				}
				for _, set := range organization.VariableSets {
					item.VariableSets = append(item.VariableSets, terraformCloudVariableSet{
						ID: set.ID, Name: set.Name, Description: set.Description, Global: set.Global,
					})
				}
				for _, workspace := range organization.Workspaces {
					item.Workspaces = append(item.Workspaces, idName{ID: workspace.ID, Name: workspace.Name})
				}
				res = append(res, item)
			}
			return &res, nil
		})
}
