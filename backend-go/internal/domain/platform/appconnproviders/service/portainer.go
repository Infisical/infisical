package service

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// Portainer ignores env when updating a Kubernetes stack, so those are not offered as targets.
const portainerStackTypeKubernetes = 3

type portainerCredentials struct {
	InstanceURL string `json:"instanceUrl"`
	APIToken    string `json:"apiToken"`
}

type PortainerEnvironment struct {
	ID   int64
	Name string
}

type PortainerStack struct {
	ID            int64
	Name          string
	EnvironmentID int64
	IsGitBased    bool
}

func (l *Lookups) ListPortainerEnvironments(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID) ([]PortainerEnvironment, error) {
	var listed []struct {
		ID   int64  `json:"Id"`
		Name string `json:"Name"`
	}
	if err := l.portainerGet(ctx, actor, connectionID, "/endpoints", "environments", &listed); err != nil {
		return nil, err
	}
	environments := make([]PortainerEnvironment, 0, len(listed))
	for _, environment := range listed {
		environments = append(environments, PortainerEnvironment{ID: environment.ID, Name: environment.Name})
	}
	return environments, nil
}

func (l *Lookups) ListPortainerStacks(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID) ([]PortainerStack, error) {
	var listed []struct {
		ID         int64  `json:"Id"`
		Name       string `json:"Name"`
		Type       int    `json:"Type"`
		EndpointID int64  `json:"EndpointId"`
		// Portainer 2.45 moved the Git settings onto a Source referenced by WorkflowID; older releases only have GitConfig.
		WorkflowID json.RawMessage `json:"WorkflowID"`
		GitConfig  *struct {
			URL string `json:"URL"`
		} `json:"GitConfig"`
	}
	if err := l.portainerGet(ctx, actor, connectionID, "/stacks", "stacks", &listed); err != nil {
		return nil, err
	}
	stacks := make([]PortainerStack, 0, len(listed))
	for _, stack := range listed {
		if stack.Type == portainerStackTypeKubernetes {
			continue
		}
		workflow := strings.Trim(string(stack.WorkflowID), `"`)
		hasWorkflow := workflow != "" && workflow != "null" && workflow != "0" && workflow != "false"
		stacks = append(stacks, PortainerStack{
			ID:            stack.ID,
			Name:          stack.Name,
			EnvironmentID: stack.EndpointID,
			IsGitBased:    hasWorkflow || (stack.GitConfig != nil && stack.GitConfig.URL != ""),
		})
	}
	return stacks, nil
}

func (l *Lookups) portainerGet(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID, path, what string, out any) error {
	var credentials portainerCredentials
	if _, err := l.connectDirect(ctx, actor, models.AppPortainer, connectionID, &credentials); err != nil {
		return err
	}
	err := l.doJSON(ctx, httpCall{
		URL:     trimTrailingSlash(credentials.InstanceURL) + "/api" + path,
		Headers: map[string]string{"X-API-Key": credentials.APIToken},
	}, out)
	if err != nil {
		l.logger.ErrorContext(ctx, "Failed to list Portainer "+what, "error", err)
		return errutil.BadRequest("Failed to list Portainer %s: %s", what, portainerErrorMessage(err))
	}
	return nil
}

// portainerErrorMessage explains a failed request in terms the user can act on.
func portainerErrorMessage(err error) string {
	var failed *statusError
	if !errors.As(err, &failed) {
		return requestMessage(err)
	}
	var body struct {
		Message string `json:"message"`
		Details string `json:"details"`
	}
	_ = json.Unmarshal(failed.Body, &body)
	detail := body.Message
	if body.Message != "" && body.Details != "" {
		detail += ": " + body.Details
	} else if body.Details != "" {
		detail = body.Details
	}
	switch {
	case failed.Status == http.StatusUnauthorized:
		return "Portainer rejected the API token"
	case failed.Status == http.StatusForbidden && detail != "":
		return "the API token's user is not allowed to perform this action in Portainer (" + detail + ")"
	case failed.Status == http.StatusForbidden:
		return "the API token's user is not allowed to perform this action in Portainer"
	case detail != "":
		return detail
	}
	return failed.Error()
}
