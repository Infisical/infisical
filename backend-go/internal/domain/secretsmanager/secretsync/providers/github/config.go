package github

import (
	"encoding/json"

	"github.com/infisical/api/internal/platform/errutil"
)

type scope string

const (
	scopeOrganization          scope = "organization"
	scopeRepository            scope = "repository"
	scopeRepositoryEnvironment scope = "repository-environment"
)

type secretType string

const (
	secretTypeActions    secretType = "actions"
	secretTypeDependabot secretType = "dependabot"
	secretTypeCodespaces secretType = "codespaces"
)

type visibility string

const (
	visibilityAll      visibility = "all"
	visibilityPrivate  visibility = "private"
	visibilitySelected visibility = "selected"
)

// config is the destinationConfig of a GitHub sync. SecretType is empty on syncs saved before it
// existed; those sync Actions secrets.
type config struct {
	Scope                 scope      `json:"scope"`
	SecretType            secretType `json:"secretType,omitempty"`
	Org                   string     `json:"org,omitempty"`
	Visibility            visibility `json:"visibility,omitempty"`
	SelectedRepositoryIDs []int64    `json:"selectedRepositoryIds,omitempty"`
	Owner                 string     `json:"owner,omitempty"`
	Repo                  string     `json:"repo,omitempty"`
	Env                   string     `json:"env,omitempty"`
}

func (c *config) secretType() secretType {
	if c.SecretType == "" {
		return secretTypeActions
	}
	return c.SecretType
}

func (c *config) isOrganization() bool { return c.Scope == scopeOrganization }

var (
	scopes       = []string{string(scopeOrganization), string(scopeRepository), string(scopeRepositoryEnvironment)}
	secretTypes  = []string{string(secretTypeActions), string(secretTypeDependabot), string(secretTypeCodespaces)}
	visibilities = []string{string(visibilityAll), string(visibilityPrivate), string(visibilitySelected)}
)

const root = "destinationConfig"

type rawConfig struct {
	Scope                 *string          `json:"scope"`
	SecretType            *string          `json:"secretType"`
	Org                   *string          `json:"org"`
	Visibility            *string          `json:"visibility"`
	SelectedRepositoryIDs *json.RawMessage `json:"selectedRepositoryIds"`
	Owner                 *string          `json:"owner"`
	Repo                  *string          `json:"repo"`
	Env                   *string          `json:"env"`
}

func requiredString(issues *[]errutil.Issue, value *string, minMessage, field string) string {
	switch {
	case value == nil:
		*issues = append(*issues, errutil.Required("string", root, field))
		return ""
	case *value == "":
		*issues = append(*issues, errutil.TooSmall(errutil.SizeString, 1, minMessage, root, field))
	}
	return *value
}

func oneOf(value string, options []string) bool {
	for _, o := range options {
		if o == value {
			return true
		}
	}
	return false
}

// parseConfig mirrors GitHubSyncDestinationConfigSchema: a union on scope, secretType defaulting
// to actions, then the cross-field refinements.
func parseConfig(raw json.RawMessage) (json.RawMessage, error) {
	var in rawConfig
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, errutil.Issues(errutil.InvalidType("object", "unknown", root))
	}
	if in.Scope == nil || !oneOf(*in.Scope, scopes) {
		return nil, errutil.Issues(errutil.InvalidDiscriminator(scopes, root, "scope"))
	}
	var issues []errutil.Issue
	c := config{Scope: scope(*in.Scope), SecretType: secretTypeActions}
	if in.SecretType != nil {
		if !oneOf(*in.SecretType, secretTypes) {
			issues = append(issues, errutil.InvalidEnum(secretTypes, *in.SecretType, root, "secretType"))
		}
		c.SecretType = secretType(*in.SecretType)
	}
	switch c.Scope {
	case scopeOrganization:
		c.Org = requiredString(&issues, in.Org, "Organization name required", "org")
		switch {
		case in.Visibility == nil:
			issues = append(issues, errutil.Required("string", root, "visibility"))
		case !oneOf(*in.Visibility, visibilities):
			issues = append(issues, errutil.InvalidEnum(visibilities, *in.Visibility, root, "visibility"))
		default:
			c.Visibility = visibility(*in.Visibility)
		}
		if in.SelectedRepositoryIDs != nil && string(*in.SelectedRepositoryIDs) != "null" {
			if err := json.Unmarshal(*in.SelectedRepositoryIDs, &c.SelectedRepositoryIDs); err != nil {
				issues = append(issues, errutil.InvalidType("array", "unknown", root, "selectedRepositoryIds"))
			}
		}
	case scopeRepository, scopeRepositoryEnvironment:
		c.Owner = requiredString(&issues, in.Owner, "Repository owner name required", "owner")
		c.Repo = requiredString(&issues, in.Repo, "Repository name required", "repo")
		if c.Scope == scopeRepositoryEnvironment {
			c.Env = requiredString(&issues, in.Env, "Environment name required", "env")
		}
	}
	if len(issues) > 0 {
		return nil, errutil.Issues(issues...)
	}
	if c.Scope == scopeRepositoryEnvironment && c.SecretType != secretTypeActions {
		issues = append(issues, errutil.Custom("Repository environment scope is only available for Actions secrets", root, "secretType"))
	}
	if c.isOrganization() {
		if c.Visibility == visibilitySelected {
			if len(c.SelectedRepositoryIDs) == 0 {
				issues = append(issues, errutil.Custom("Select at least 1 repository", root, "selectedRepositoryIds"))
			}
		} else if len(c.SelectedRepositoryIDs) > 0 {
			issues = append(issues, errutil.Custom(`Selected repositories is only supported for visibility "Selected"`, root, "selectedRepositoryIds"))
		}
	}
	if len(issues) > 0 {
		return nil, errutil.Issues(issues...)
	}
	return json.Marshal(c)
}
