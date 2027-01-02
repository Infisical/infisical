package models

import (
	"encoding/json"
	"fmt"
	"math"
	"strconv"
	"strings"

	"github.com/infisical/api/internal/platform/errutil"
)

// EnvOverrideGroup is a set of overridable env keys the admin console shows together.
type EnvOverrideGroup struct {
	Key    string
	Name   string
	Fields []EnvOverrideField
}

type EnvOverrideField struct {
	Key         string
	Description string
}

// OrganizedEnvOverrides is the stored overrides laid out for the admin console, in display order.
type OrganizedEnvOverrides []OrganizedEnvOverrideGroup

type OrganizedEnvOverrideGroup struct {
	Key    string
	Name   string
	Fields []OrganizedEnvOverrideField
}

type OrganizedEnvOverrideField struct {
	Key         string
	Value       string
	HasEnvEntry bool
	Description string
}

const (
	defaultGitLabURL = "https://gitlab.com"

	envDisablePostgresAuditLogStorage = "DISABLE_POSTGRES_AUDIT_LOG_STORAGE"
	envDisableAuditLogStorage         = "DISABLE_AUDIT_LOG_STORAGE"
	envDisablePublicSecretSharing     = "DISABLE_PUBLIC_SECRET_SHARING"
	envV4RolloutPercentage            = "V4_ROLLOUT_PERCENTAGE"
	envGitLabLoginURL                 = "CLIENT_GITLAB_LOGIN_URL"
)

// fallbackEnvKeys maps an overridable key to the process-env key read when it is unset. The fallback
// keys are not overridable themselves, so a stored override can never replace them.
var fallbackEnvKeys = map[string]string{
	"INF_APP_CONNECTION_AZURE_APP_CONFIGURATION_CLIENT_ID":     "INF_APP_CONNECTION_AZURE_CLIENT_ID",
	"INF_APP_CONNECTION_AZURE_APP_CONFIGURATION_CLIENT_SECRET": "INF_APP_CONNECTION_AZURE_CLIENT_SECRET",
	"INF_APP_CONNECTION_AZURE_KEY_VAULT_CLIENT_ID":             "INF_APP_CONNECTION_AZURE_CLIENT_ID",
	"INF_APP_CONNECTION_AZURE_KEY_VAULT_CLIENT_SECRET":         "INF_APP_CONNECTION_AZURE_CLIENT_SECRET",
	"INF_APP_CONNECTION_AZURE_CLIENT_SECRETS_CLIENT_ID":        "INF_APP_CONNECTION_AZURE_CLIENT_ID",
	"INF_APP_CONNECTION_AZURE_CLIENT_SECRETS_CLIENT_SECRET":    "INF_APP_CONNECTION_AZURE_CLIENT_SECRET",
	"INF_APP_CONNECTION_AZURE_DEVOPS_CLIENT_ID":                "INF_APP_CONNECTION_AZURE_CLIENT_ID",
	"INF_APP_CONNECTION_AZURE_DEVOPS_CLIENT_SECRET":            "INF_APP_CONNECTION_AZURE_CLIENT_SECRET",
	"INF_APP_CONNECTION_HEROKU_OAUTH_CLIENT_ID":                "CLIENT_ID_HEROKU",
	"INF_APP_CONNECTION_HEROKU_OAUTH_CLIENT_SECRET":            "CLIENT_SECRET_HEROKU",
}

var githubRadarKeys = []string{
	"INF_APP_CONNECTION_GITHUB_RADAR_APP_ID",
	"INF_APP_CONNECTION_GITHUB_RADAR_APP_PRIVATE_KEY",
	"INF_APP_CONNECTION_GITHUB_RADAR_APP_SLUG",
	"INF_APP_CONNECTION_GITHUB_RADAR_APP_CLIENT_ID",
	"INF_APP_CONNECTION_GITHUB_RADAR_APP_CLIENT_SECRET",
	"INF_APP_CONNECTION_GITHUB_RADAR_APP_WEBHOOK_SECRET",
}

// OverridableEnv is every env value an instance admin can override, resolved: the stored overrides
// on top of the process env. It holds plaintext secrets; read the value you need and drop the rest.
type OverridableEnv struct {
	text map[string]string

	DisablePostgresAuditLogStorage bool
	// DisableAuditLogStorage is nil when the legacy key is unset.
	DisableAuditLogStorage     *bool
	DisablePublicSecretSharing bool
	V4RolloutPercentage        int
	IsGithubRadarConfigured    bool
}

// Get returns the resolved value of a text key, "" when unset.
func (e OverridableEnv) Get(key string) string { return e.text[key] }

// ProcessEnv is a snapshot of the process environment.
type ProcessEnv map[string]string

// EnvOverrides is the env values an instance admin stored to replace the process env.
type EnvOverrides struct {
	values map[string]string
}

// EnvOverrideKeys lists every overridable key.
func EnvOverrideKeys() []string {
	var keys []string
	for _, g := range overrideGroups {
		for _, f := range g.Fields {
			keys = append(keys, f.Key)
		}
	}
	return keys
}

func isOverridable(key string) bool {
	for _, g := range overrideGroups {
		for _, f := range g.Fields {
			if f.Key == key {
				return true
			}
		}
	}
	return false
}

func onlyOverridable(raw map[string]string) map[string]string {
	values := make(map[string]string, len(raw))
	for k, v := range raw {
		if isOverridable(k) {
			values[k] = v
		}
	}
	return values
}

func NoEnvOverrides() EnvOverrides { return EnvOverrides{values: map[string]string{}} }

// NewEnvOverrides keeps the overridable keys of raw and refuses values the env schema rejects.
func NewEnvOverrides(raw map[string]string) (EnvOverrides, error) {
	values := onlyOverridable(raw)
	if v, ok := values[envV4RolloutPercentage]; ok && strings.TrimSpace(v) != "" {
		if _, issues := parseRolloutPercentage(strings.TrimSpace(v)); len(issues) > 0 {
			lines := make([]string, len(issues))
			for i, issue := range issues {
				lines[i] = fmt.Sprintf("Key: %q, Error: %s", envV4RolloutPercentage, issue)
			}
			return EnvOverrides{}, errutil.BadRequest("%s", strings.Join(lines, "\n"))
		}
	}
	return EnvOverrides{values: values}, nil
}

// RestoreEnvOverrides drops any stored key that is no longer overridable.
func RestoreEnvOverrides(record map[string]string) EnvOverrides {
	return EnvOverrides{values: onlyOverridable(record)}
}

func EnvOverridesFromBytes(plainText []byte) (EnvOverrides, error) {
	var record map[string]string
	if err := json.Unmarshal(plainText, &record); err != nil {
		return EnvOverrides{}, fmt.Errorf("parse stored env overrides: %w", err)
	}
	return RestoreEnvOverrides(record), nil
}

func (o EnvOverrides) Bytes() []byte {
	b, _ := json.Marshal(o.values)
	return b
}

func (o EnvOverrides) Values() map[string]string {
	out := make(map[string]string, len(o.values))
	for k, v := range o.values {
		out[k] = v
	}
	return out
}

// parseRolloutPercentage reads a whole number from 0 to 100 and reports why a value is not one.
func parseRolloutPercentage(raw string) (int, []string) {
	n, err := strconv.ParseFloat(raw, 64)
	if err != nil || math.IsNaN(n) {
		return 0, []string{"Expected number, received nan"}
	}
	var issues []string
	if n != math.Trunc(n) {
		issues = append(issues, "Expected integer, received float")
	}
	if n < 0 {
		issues = append(issues, "Number must be greater than or equal to 0")
	}
	if n > 100 {
		issues = append(issues, "Number must be less than or equal to 100")
	}
	return int(n), issues
}

// Resolve lays the stored overrides over the process env. A stored empty value hides the process
// env's value for that key.
func (o EnvOverrides) Resolve(processEnv ProcessEnv) OverridableEnv {
	lookup := func(key string) (string, bool) {
		if v, ok := o.values[key]; ok {
			return v, true
		}
		v, ok := processEnv[key]
		return v, ok
	}
	trimmed := func(key string) string {
		v, _ := lookup(key)
		return strings.TrimSpace(v)
	}

	env := OverridableEnv{text: map[string]string{}}
	for _, key := range EnvOverrideKeys() {
		switch key {
		case envDisablePostgresAuditLogStorage, envDisableAuditLogStorage, envDisablePublicSecretSharing,
			envV4RolloutPercentage, envGitLabLoginURL:
			continue
		}
		value := trimmed(key)
		if fallback, ok := fallbackEnvKeys[key]; ok && value == "" {
			value = strings.TrimSpace(processEnv[fallback])
		}
		if value != "" {
			env.text[key] = value
		}
	}

	gitlabURL := trimmed(envGitLabLoginURL)
	if gitlabURL == "" {
		if legacy, ok := processEnv["URL_GITLAB_LOGIN"]; ok {
			gitlabURL = legacy
		} else {
			gitlabURL = defaultGitLabURL
		}
	}
	if gitlabURL != "" {
		env.text[envGitLabLoginURL] = gitlabURL
	}

	if v, ok := lookup(envDisableAuditLogStorage); ok {
		legacy := v == "true"
		env.DisableAuditLogStorage = &legacy
		env.DisablePostgresAuditLogStorage = legacy
	}
	if v, ok := lookup(envDisablePostgresAuditLogStorage); ok {
		env.DisablePostgresAuditLogStorage = v == "true"
	}
	if v, ok := lookup(envDisablePublicSecretSharing); ok {
		env.DisablePublicSecretSharing = v == "true"
	}
	if raw := trimmed(envV4RolloutPercentage); raw != "" {
		if n, issues := parseRolloutPercentage(raw); len(issues) == 0 {
			env.V4RolloutPercentage = n
		}
	}

	env.IsGithubRadarConfigured = true
	for _, key := range githubRadarKeys {
		if env.text[key] == "" {
			env.IsGithubRadarConfigured = false
		}
	}
	return env
}

// Organize lists every overridable key with its stored value and whether the process env sets it.
func (o EnvOverrides) Organize(processEnv ProcessEnv) OrganizedEnvOverrides {
	fromEnv := NoEnvOverrides().Resolve(processEnv)
	hasEnvEntry := func(key string) bool {
		switch key {
		case envDisablePostgresAuditLogStorage:
			return fromEnv.DisablePostgresAuditLogStorage
		case envDisableAuditLogStorage:
			return fromEnv.DisableAuditLogStorage != nil && *fromEnv.DisableAuditLogStorage
		case envDisablePublicSecretSharing:
			return fromEnv.DisablePublicSecretSharing
		case envV4RolloutPercentage:
			return fromEnv.V4RolloutPercentage != 0 || processEnv[key] != ""
		}
		return fromEnv.text[key] != ""
	}

	organized := make(OrganizedEnvOverrides, 0, len(overrideGroups))
	for _, group := range overrideGroups {
		fields := make([]OrganizedEnvOverrideField, 0, len(group.Fields))
		for _, f := range group.Fields {
			fields = append(fields, OrganizedEnvOverrideField{
				Key: f.Key, Value: o.values[f.Key], HasEnvEntry: hasEnvEntry(f.Key), Description: f.Description,
			})
		}
		organized = append(organized, OrganizedEnvOverrideGroup{Key: group.Key, Name: group.Name, Fields: fields})
	}
	return organized
}
