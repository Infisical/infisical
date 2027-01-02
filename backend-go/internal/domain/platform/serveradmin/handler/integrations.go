package handler

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"

	instanceconfigmodels "github.com/infisical/api/internal/domain/platform/instanceconfig/models"
	instanceconfigservice "github.com/infisical/api/internal/domain/platform/instanceconfig/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// AdminConsole is what only a server admin may read.
type AdminConsole interface {
	GetIntegrationCredentials(ctx context.Context) (*instanceconfigservice.IntegrationCredentials, error)
	GetEnvOverridesOrganized(ctx context.Context) (instanceconfigmodels.OrganizedEnvOverrides, error)
}

func requireServerAdmin(ctx context.Context) error {
	caller, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return err
	}
	return auth.RequireSuperAdmin(caller)
}

type slackIntegration struct {
	ClientID        string `json:"clientId"`
	ClientSecret    string `json:"clientSecret"`
	SigningSecret   string `json:"signingSecret"`
	CommandsEnabled bool   `json:"commandsEnabled"`
}

type microsoftTeamsIntegration struct {
	AppID        string `json:"appId"`
	ClientSecret string `json:"clientSecret"`
	BotID        string `json:"botId"`
}

type gitHubAppIntegration struct {
	ClientID     string `json:"clientId"`
	ClientSecret string `json:"clientSecret"`
	AppSlug      string `json:"appSlug"`
	AppID        string `json:"appId"`
	PrivateKey   string `json:"privateKey"`
}

type integrationsRes struct {
	Slack               slackIntegration          `json:"slack"`
	MicrosoftTeams      microsoftTeamsIntegration `json:"microsoftTeams"`
	GitHubAppConnection gitHubAppIntegration      `json:"gitHubAppConnection"`
}

func (h *Handler) getIntegrations(ctx context.Context, _ *route.Empty) (*integrationsRes, error) {
	if err := requireServerAdmin(ctx); err != nil {
		return nil, err
	}
	credentials, err := h.deps.AdminConsole.GetIntegrationCredentials(ctx)
	if err != nil {
		return nil, err
	}
	settings, err := h.deps.InstanceConfig.GetSettings(ctx)
	if err != nil {
		return nil, err
	}
	slack, teams, gitHub := credentials.Slack, credentials.MicrosoftTeams, credentials.GitHubAppConnection
	return &integrationsRes{
		Slack: slackIntegration{
			ClientID: slack.ClientID, ClientSecret: slack.ClientSecret, SigningSecret: slack.SigningSecret,
			CommandsEnabled: settings.SlackCommandsEnabled,
		},
		MicrosoftTeams: microsoftTeamsIntegration{AppID: teams.AppID, ClientSecret: teams.ClientSecret, BotID: teams.BotID},
		GitHubAppConnection: gitHubAppIntegration{
			ClientID: gitHub.ClientID, ClientSecret: gitHub.ClientSecret, AppSlug: gitHub.AppSlug,
			AppID: gitHub.AppID, PrivateKey: gitHub.PrivateKey,
		},
	}, nil
}

type envOverrideField struct {
	Key         string `json:"key"`
	Value       string `json:"value"`
	HasEnvEntry bool   `json:"hasEnvEntry"`
	Description string `json:"description,omitempty"`
}

type envOverrideGroup struct {
	Name   string             `json:"name"`
	Fields []envOverrideField `json:"fields"`
}

// envOverridesRes is a JSON object keyed by group. It writes itself because the admin console shows the
// groups in the order they arrive, and a Go map would sort them.
type envOverridesRes struct {
	groups instanceconfigmodels.OrganizedEnvOverrides
}

func (res *envOverridesRes) MarshalJSON() ([]byte, error) {
	var out bytes.Buffer
	out.WriteByte('{')
	for i, group := range res.groups {
		if i > 0 {
			out.WriteByte(',')
		}
		key, err := json.Marshal(group.Key)
		if err != nil {
			return nil, err
		}
		fields := make([]envOverrideField, 0, len(group.Fields))
		for _, f := range group.Fields {
			fields = append(fields, envOverrideField{Key: f.Key, Value: f.Value, HasEnvEntry: f.HasEnvEntry, Description: f.Description})
		}
		value, err := json.Marshal(envOverrideGroup{Name: group.Name, Fields: fields})
		if err != nil {
			return nil, err
		}
		out.Write(key)
		out.WriteByte(':')
		out.Write(value)
	}
	out.WriteByte('}')
	return out.Bytes(), nil
}

func (h *Handler) getEnvOverrides(ctx context.Context, _ *route.Empty) (*envOverridesRes, error) {
	if err := requireServerAdmin(ctx); err != nil {
		return nil, err
	}
	groups, err := h.deps.AdminConsole.GetEnvOverridesOrganized(ctx)
	if err != nil {
		return nil, err
	}
	return &envOverridesRes{groups: groups}, nil
}

func (h *Handler) registerConsoleReads(r *route.Router) {
	adminAuth := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	route.Register(r, route.Route[route.Empty, integrationsRes]{
		Method: http.MethodGet, Path: "/integrations",
		OperationID: "getAdminIntegrations", Hidden: true, RateLimit: route.ReadLimit, Auth: adminAuth,
		Handler: h.getIntegrations,
	})
	route.Register(r, route.Route[route.Empty, envOverridesRes]{
		Method: http.MethodGet, Path: "/env-overrides",
		OperationID: "getAdminEnvOverrides", Hidden: true, RateLimit: route.ReadLimit, Auth: adminAuth,
		Handler: h.getEnvOverrides,
	})
}
