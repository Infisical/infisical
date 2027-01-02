package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/auth"
)

const (
	railwayAPIURL = "https://backboard.railway.app/graphql/v2"

	railwayMethodAccountToken = "account-token"
	railwayMethodProjectToken = "project-token"
	railwayMethodTeamToken    = "team-token"

	railwayProjectFields = `id, name, services { edges { node { id, name } } } environments { edges { node { name, id } } }`
)

type railwayCredentials struct {
	APIToken string `json:"apiToken"`
}

type RailwayResource struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type RailwayProject struct {
	ID           string
	Name         string
	Services     []RailwayResource
	Environments []RailwayResource
}

type railwayEdges struct {
	Edges []struct {
		Node RailwayResource `json:"node"`
	} `json:"edges"`
}

func (e railwayEdges) nodes() []RailwayResource {
	nodes := make([]RailwayResource, 0, len(e.Edges))
	for _, edge := range e.Edges {
		nodes = append(nodes, edge.Node)
	}
	return nodes
}

type railwayProjectNode struct {
	ID           string       `json:"id"`
	Name         string       `json:"name"`
	Services     railwayEdges `json:"services"`
	Environments railwayEdges `json:"environments"`
}

func (n railwayProjectNode) project() RailwayProject {
	return RailwayProject{ID: n.ID, Name: n.Name, Services: n.Services.nodes(), Environments: n.Environments.nodes()}
}

type railwayProjectEdges struct {
	Edges []struct {
		Node railwayProjectNode `json:"node"`
	} `json:"edges"`
}

func (e railwayProjectEdges) projects() []RailwayProject {
	projects := make([]RailwayProject, 0, len(e.Edges))
	for _, edge := range e.Edges {
		projects = append(projects, edge.Node.project())
	}
	return projects
}

// ListRailwayProjects lists what the token can reach: every workspace's projects for an account
// token, the team's projects for a team token, the one project for a project token. A Railway
// failure reads as no projects.
func (l *Lookups) ListRailwayProjects(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID) ([]RailwayProject, error) {
	var credentials railwayCredentials
	connection, err := l.connect(ctx, actor, models.AppRailway, connectionID, &credentials)
	if err != nil {
		return nil, err
	}
	projects, err := l.railwayProjects(ctx, connection.Method, credentials.APIToken)
	if err != nil {
		l.logger.ErrorContext(ctx, "Failed to establish connection with Railway", "error", err)
		return []RailwayProject{}, nil
	}
	return projects, nil
}

func (l *Lookups) railwayProjects(ctx context.Context, method, token string) ([]RailwayProject, error) {
	switch method {
	case railwayMethodTeamToken:
		var data struct {
			Projects railwayProjectEdges `json:"projects"`
		}
		query := `{ projects { edges { node { ` + railwayProjectFields + ` } } } }`
		if err := l.railwayQuery(ctx, method, token, query, nil, &data); err != nil {
			return nil, err
		}
		return data.Projects.projects(), nil
	case railwayMethodAccountToken:
		var account struct {
			Me struct {
				Workspaces []RailwayResource `json:"workspaces"`
			} `json:"me"`
		}
		if err := l.railwayQuery(ctx, method, token, `{ me { workspaces { id name } } }`, nil, &account); err != nil {
			return nil, err
		}
		projects := []RailwayProject{}
		query := `query workspace($workspaceId: String!) { workspace(workspaceId: $workspaceId) { projects { edges { node { ` + railwayProjectFields + ` } } } } }`
		for _, workspace := range account.Me.Workspaces {
			var data struct {
				Workspace struct {
					Projects railwayProjectEdges `json:"projects"`
				} `json:"workspace"`
			}
			if err := l.railwayQuery(ctx, method, token, query, map[string]any{"workspaceId": workspace.ID}, &data); err != nil {
				return nil, err
			}
			projects = append(projects, data.Workspace.Projects.projects()...)
		}
		return projects, nil
	case railwayMethodProjectToken:
		var data struct {
			ProjectToken struct {
				Project railwayProjectNode `json:"project"`
			} `json:"projectToken"`
		}
		query := `query { projectToken { project { ` + railwayProjectFields + ` } } }`
		if err := l.railwayQuery(ctx, method, token, query, nil, &data); err != nil {
			return nil, err
		}
		return []RailwayProject{data.ProjectToken.Project.project()}, nil
	default:
		return nil, errors.New("unsupported Railway connection method")
	}
}

// railwayQuery runs one GraphQL query. Railway answers 200 with an errors list when it refuses one.
func (l *Lookups) railwayQuery(ctx context.Context, method, token, query string, variables map[string]any, data any) error {
	headers := map[string]string{"Authorization": token}
	if method == railwayMethodProjectToken {
		headers = map[string]string{"Project-Access-Token": token}
	}
	if variables == nil {
		variables = map[string]any{}
	}
	var response struct {
		Data   json.RawMessage `json:"data"`
		Errors []struct {
			Message string `json:"message"`
		} `json:"errors"`
	}
	err := l.doJSON(ctx, httpCall{
		Method:  http.MethodPost,
		URL:     railwayAPIURL,
		Headers: headers,
		Body:    map[string]any{"query": query, "variables": variables},
	}, &response)
	if err != nil {
		return err
	}
	if len(response.Errors) > 0 {
		return errors.New(response.Errors[0].Message)
	}
	if err := json.Unmarshal(response.Data, data); err != nil {
		return fmt.Errorf("reading Railway response: %w", err)
	}
	return nil
}
