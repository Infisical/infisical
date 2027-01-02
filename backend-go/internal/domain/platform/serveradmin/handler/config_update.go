package handler

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"

	icmodels "github.com/infisical/api/internal/domain/platform/instanceconfig/models"
	icservice "github.com/infisical/api/internal/domain/platform/instanceconfig/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/validate"
)

type ConfigUpdater interface {
	Update(ctx context.Context, actor *auth.Identity, patch *icservice.Patch) (*icmodels.Settings, error)
}

type ConfigUpdateHandler struct{ config ConfigUpdater }

func NewConfigUpdate(config ConfigUpdater) *ConfigUpdateHandler {
	return &ConfigUpdateHandler{config: config}
}

// nullableString tells an absent field (keep what is stored) from an explicit null (clear it).
type nullableString struct {
	Set   bool
	Value *string
}

func (n *nullableString) UnmarshalJSON(data []byte) error {
	n.Set = true
	if bytes.Equal(data, []byte("null")) {
		return nil
	}
	return json.Unmarshal(data, &n.Value)
}

type updateConfigReq struct {
	Body struct {
		AllowSignUp                     *bool             `json:"allowSignUp"`
		AllowedSignUpDomain             nullableString    `json:"allowedSignUpDomain"`
		TrustLdapEmails                 *bool             `json:"trustLdapEmails"`
		OnboardingCompleted             *bool             `json:"onboardingCompleted"`
		DefaultAuthOrgID                nullableString    `json:"defaultAuthOrgId"`
		EnabledLoginMethods             []string          `json:"enabledLoginMethods"`
		SlackClientID                   *string           `json:"slackClientId"`
		SlackClientSecret               *string           `json:"slackClientSecret"`
		SlackSigningSecret              *string           `json:"slackSigningSecret"`
		SlackCommandsEnabled            *bool             `json:"slackCommandsEnabled" doc:"Turn on after adding the /infisical slash command to the instance's Slack app. Needs the signing secret."`
		MicrosoftTeamsAppID             *string           `json:"microsoftTeamsAppId"`
		MicrosoftTeamsClientSecret      *string           `json:"microsoftTeamsClientSecret"`
		MicrosoftTeamsBotID             *string           `json:"microsoftTeamsBotId"`
		GitHubAppConnectionClientID     *string           `json:"gitHubAppConnectionClientId"`
		GitHubAppConnectionClientSecret *string           `json:"gitHubAppConnectionClientSecret"`
		GitHubAppConnectionSlug         *string           `json:"gitHubAppConnectionSlug"`
		GitHubAppConnectionID           *string           `json:"gitHubAppConnectionId"`
		GitHubAppConnectionPrivateKey   *string           `json:"gitHubAppConnectionPrivateKey"`
		AuthConsentContent              *string           `json:"authConsentContent"`
		PageFrameContent                *string           `json:"pageFrameContent"`
		AllowedStorageHostnames         []string          `json:"allowedStorageHostnames"`
		EnvOverrides                    map[string]string `json:"envOverrides"`
	}
}

// updatedConfig is SanitizedSuperAdminSchema filled from the stored settings.
type updatedConfig struct {
	ID                         string                  `json:"id"`
	Initialized                *bool                   `json:"initialized"`
	AllowSignUp                *bool                   `json:"allowSignUp"`
	AllowedSignUpDomain        *string                 `json:"allowedSignUpDomain"`
	DefaultAuthOrgID           *string                 `json:"defaultAuthOrgId"`
	EnabledLoginMethods        []string                `json:"enabledLoginMethods"`
	AuthConsentContent         *string                 `json:"authConsentContent"`
	PageFrameContent           *string                 `json:"pageFrameContent"`
	AllowedStorageHostnames    []string                `json:"allowedStorageHostnames"`
	FipsEnabled                bool                    `json:"fipsEnabled"`
	InstanceID                 string                  `json:"instanceId"`
	CreatedAt                  string                  `json:"createdAt"`
	TrustLdapEmails            *bool                   `json:"trustLdapEmails"`
	OnboardingCompleted        bool                    `json:"onboardingCompleted"`
	AdminIdentityIDs           []string                `json:"adminIdentityIds"`
	DefaultAuthOrgSlug         *string                 `json:"defaultAuthOrgSlug"`
	DefaultAuthOrgAuthEnforced *bool                   `json:"defaultAuthOrgAuthEnforced,omitempty"`
	DefaultAuthOrgAuthMethod   *string                 `json:"defaultAuthOrgAuthMethod,omitempty"`
	PasswordPolicy             validate.PasswordPolicy `json:"passwordPolicy"`
	PKCS12PasswordPolicy       validate.PasswordPolicy `json:"pkcs12PasswordPolicy"`
}

type updateConfigRes struct {
	Config updatedConfig `json:"config"`
}

const (
	maxAllowedStorageHostnames = 50
	maxStorageHostnameLength   = 253
	maxSlackSigningSecret      = 256
)

var storageHostname = regexp.MustCompile(`^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]{1,5})?$`)

func isStorageHostname(hostname string) bool {
	if !storageHostname.MatchString(hostname) {
		return false
	}
	parsed, err := url.Parse("https://" + hostname)
	return err == nil && strings.TrimSuffix(parsed.Host, ":443") == hostname
}

func loginMethodNames() []string {
	return []string{
		string(icmodels.LoginMethodEmail), string(icmodels.LoginMethodGoogle), string(icmodels.LoginMethodGitHub),
		string(icmodels.LoginMethodGitLab), string(icmodels.LoginMethodSAML), string(icmodels.LoginMethodLDAP),
		string(icmodels.LoginMethodOIDC),
	}
}

// normalizeUpdateConfig applies the schema's transforms (trim, lower-case) and reports its issues in
// schema order.
func normalizeUpdateConfig(_ context.Context, req *updateConfigReq) error {
	body := &req.Body
	var issues []errutil.Issue
	if domain := body.AllowedSignUpDomain.Value; domain != nil {
		normalized, problems := validate.ParseAllowedEmailDomains(*domain)
		for _, problem := range problems {
			issues = append(issues, errutil.Custom(problem, "allowedSignUpDomain"))
		}
		*domain = normalized
	}
	if body.EnabledLoginMethods != nil {
		methods := loginMethodNames()
		for i, method := range body.EnabledLoginMethods {
			if !slices.Contains(methods, method) {
				issues = append(issues, errutil.InvalidEnum(methods, method, "enabledLoginMethods", i))
			}
		}
		if len(body.EnabledLoginMethods) == 0 {
			issues = append(issues, errutil.Custom("At least one login method should be enabled.", "enabledLoginMethods"))
		}
	}
	if body.SlackSigningSecret != nil {
		*body.SlackSigningSecret = strings.TrimSpace(*body.SlackSigningSecret)
		if len([]rune(*body.SlackSigningSecret)) > maxSlackSigningSecret {
			issues = append(issues, errutil.TooBig(errutil.SizeString, maxSlackSigningSecret, "", "slackSigningSecret"))
		}
	}
	for _, content := range []struct {
		value   *string
		field   string
		message string
	}{
		{body.AuthConsentContent, "authConsentContent", "Auth consent content contains unsafe HTML."},
		{body.PageFrameContent, "pageFrameContent", "Page frame content contains unsafe HTML."},
	} {
		if content.value == nil {
			continue
		}
		*content.value = strings.TrimSpace(*content.value)
		if !validate.IsSanitizedHTML(*content.value) {
			issues = append(issues, errutil.Custom(content.message, content.field))
		}
	}
	for i, hostname := range body.AllowedStorageHostnames {
		hostname = strings.ToLower(strings.TrimSpace(hostname))
		body.AllowedStorageHostnames[i] = hostname
		if len([]rune(hostname)) > maxStorageHostnameLength {
			issues = append(issues, errutil.TooBig(errutil.SizeString, maxStorageHostnameLength,
				"Hostname cannot exceed 253 characters", "allowedStorageHostnames", i))
		}
		if !isStorageHostname(hostname) {
			issues = append(issues, errutil.Custom(
				"Enter a hostname, with a port if it isn't 443, such as minio.example.com:9000", "allowedStorageHostnames", i))
		}
	}
	if len(body.AllowedStorageHostnames) > maxAllowedStorageHostnames {
		issues = append(issues, errutil.TooBig(errutil.SizeArray, maxAllowedStorageHostnames, "", "allowedStorageHostnames"))
	}
	if body.EnvOverrides != nil {
		keys := icmodels.EnvOverrideKeys()
		for key := range body.EnvOverrides {
			if !slices.Contains(keys, key) {
				issues = append(issues, errutil.InvalidEnum(keys, key, "envOverrides", key))
			}
		}
	}
	return errutil.Issues(issues...)
}

func (h *ConfigUpdateHandler) updateConfig(ctx context.Context, req *updateConfigReq) (*updateConfigRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	if err := auth.RequireSuperAdmin(actor); err != nil {
		return nil, err
	}
	body := req.Body
	patch := &icservice.Patch{
		AllowSignUp: body.AllowSignUp, TrustLdapEmails: body.TrustLdapEmails, OnboardingCompleted: body.OnboardingCompleted,
		AuthConsentContent: body.AuthConsentContent, PageFrameContent: body.PageFrameContent,
		AllowedStorageHostnames: body.AllowedStorageHostnames, SlackCommandsEnabled: body.SlackCommandsEnabled,
		Slack: icmodels.SlackCredentialsChange{
			ClientID: body.SlackClientID, ClientSecret: body.SlackClientSecret, SigningSecret: body.SlackSigningSecret,
		},
		MicrosoftTeams: icmodels.MicrosoftTeamsCredentialsChange{
			AppID: body.MicrosoftTeamsAppID, ClientSecret: body.MicrosoftTeamsClientSecret, BotID: body.MicrosoftTeamsBotID,
		},
		GitHubApp: icmodels.GitHubAppCredentialsChange{
			ClientID: body.GitHubAppConnectionClientID, ClientSecret: body.GitHubAppConnectionClientSecret,
			AppSlug: body.GitHubAppConnectionSlug, AppID: body.GitHubAppConnectionID, PrivateKey: body.GitHubAppConnectionPrivateKey,
		},
		EnvOverrides: body.EnvOverrides,
	}
	if body.AllowedSignUpDomain.Set {
		patch.AllowedSignUpDomain = body.AllowedSignUpDomain.Value
		patch.ClearAllowedSignUpDomain = body.AllowedSignUpDomain.Value == nil
	}
	if body.DefaultAuthOrgID.Set {
		patch.DefaultAuthOrgID = body.DefaultAuthOrgID.Value
		patch.ClearDefaultAuthOrg = body.DefaultAuthOrgID.Value == nil
	}
	if body.EnabledLoginMethods != nil {
		patch.EnabledLoginMethods = make([]icmodels.LoginMethod, len(body.EnabledLoginMethods))
		for i, method := range body.EnabledLoginMethods {
			patch.EnabledLoginMethods[i] = icmodels.LoginMethod(method)
		}
	}
	settings, err := h.config.Update(ctx, actor, patch)
	if err != nil {
		return nil, err
	}
	return &updateConfigRes{Config: toUpdatedConfig(settings)}, nil
}

func toUpdatedConfig(s *icmodels.Settings) updatedConfig {
	return updatedConfig{
		ID: s.ID.String(), Initialized: s.Initialized, AllowSignUp: s.AllowSignUp, AllowedSignUpDomain: s.AllowedSignUpDomain,
		DefaultAuthOrgID: s.DefaultAuthOrgID, EnabledLoginMethods: s.EnabledLoginMethods,
		AuthConsentContent: s.AuthConsentContent, PageFrameContent: s.PageFrameContent,
		AllowedStorageHostnames: s.AllowedStorageHostnames, FipsEnabled: s.FipsEnabled,
		InstanceID: s.InstanceID.String(), CreatedAt: s.CreatedAt.UTC().Format(jsISOTime),
		TrustLdapEmails: s.TrustLdapEmails, OnboardingCompleted: s.OnboardingCompleted,
		AdminIdentityIDs: s.AdminIdentityIDs, DefaultAuthOrgSlug: s.DefaultAuthOrgSlug,
		DefaultAuthOrgAuthEnforced: s.DefaultAuthOrgAuthEnforced, DefaultAuthOrgAuthMethod: s.DefaultAuthOrgAuthMethod,
		PasswordPolicy: validate.UserPasswordPolicy, PKCS12PasswordPolicy: validate.PKCS12PasswordPolicy,
	}
}

func (h *ConfigUpdateHandler) Register(r *route.Router) {
	route.Register(r, route.Route[updateConfigReq, updateConfigRes]{
		Method: http.MethodPatch, Path: "/config",
		OperationID: "updateAdminConfig", RateLimit: route.WriteLimit,
		Auth:     route.Auth(auth.AuthModeJWT, auth.AuthModeAPIKey, auth.AuthModeIdentityAccessToken),
		Validate: normalizeUpdateConfig,
		Handler:  h.updateConfig,
	})
}
