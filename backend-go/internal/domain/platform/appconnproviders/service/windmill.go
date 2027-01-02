package service

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/auth"
)

const windmillCloudURL = "https://app.windmill.dev"

type windmillCredentials struct {
	InstanceURL string `json:"instanceUrl"`
	AccessToken string `json:"accessToken"`
}

type WindmillWorkspace struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Deleted bool   `json:"deleted"`
}

// ListWindmillWorkspaces leaves out deleted workspaces. A Windmill failure reads as no workspaces.
func (l *Lookups) ListWindmillWorkspaces(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID) ([]WindmillWorkspace, error) {
	var credentials windmillCredentials
	if _, err := l.connect(ctx, actor, models.AppWindmill, connectionID, &credentials); err != nil {
		return nil, err
	}
	instanceURL := windmillCloudURL
	if credentials.InstanceURL != "" {
		instanceURL = trimTrailingSlash(credentials.InstanceURL)
	}
	var listed []WindmillWorkspace
	if err := l.doJSON(ctx, httpCall{URL: instanceURL + "/api/workspaces/list", Headers: bearer(credentials.AccessToken)}, &listed); err != nil {
		return []WindmillWorkspace{}, nil
	}
	workspaces := make([]WindmillWorkspace, 0, len(listed))
	for _, workspace := range listed {
		if !workspace.Deleted {
			workspaces = append(workspaces, workspace)
		}
	}
	return workspaces, nil
}
