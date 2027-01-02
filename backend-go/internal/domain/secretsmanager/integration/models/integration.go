// Package models holds the legacy native integration, the pre-Secret-Syncs way of pushing a
// folder's secrets to a third party. Creating one is refused (Secret Syncs replaced them), but
// existing integrations can still be read, retargeted, synced and removed.
package models

import (
	"strings"
	"time"
)

// Kind is the third party an integration pushes to ("github", "aws-secret-manager", ...).
type Kind string

const (
	KindAWSSecretManager  Kind = "aws-secret-manager"
	KindAWSParameterStore Kind = "aws-parameter-store"
)

// Environment is the project environment an integration reads from.
type Environment struct {
	ID   string
	Slug string
	Name string
}

// Integration is one row of the integrations table plus the environment it reads from. Most
// columns are provider settings with no rule attached, so they are plain fields.
type Integration struct {
	ID                  string
	ProjectID           string
	Kind                Kind
	IntegrationAuthID   string
	Environment         Environment
	SecretPath          string
	IsActive            bool
	URL                 *string
	App                 *string
	AppID               *string
	TargetEnvironment   *string
	TargetEnvironmentID *string
	TargetService       *string
	TargetServiceID     *string
	Owner               *string
	Path                *string
	Region              *string
	Scope               *string
	// Metadata is nil when the column is null.
	Metadata      map[string]any
	CreatedAt     time.Time
	UpdatedAt     time.Time
	LastUsed      *time.Time
	IsSynced      *bool
	SyncMessage   *string
	LastSyncJobID *string
}

// Retarget is a change to an integration's source folder and provider settings. Nil fields
// keep their value; SecretPath is always written.
type Retarget struct {
	Environment       *string
	SecretPath        string
	IsActive          *bool
	App               *string
	AppID             *string
	TargetEnvironment *string
	Owner             *string
	Region            *string
	Path              *string
	Metadata          map[string]any
}

// SourceFolder is the environment and path the integration reads from after change: an empty
// value falls back to the current one.
func (i *Integration) SourceFolder(change *Retarget) (environment, secretPath string) {
	environment, secretPath = i.Environment.Slug, i.SecretPath
	if change.Environment != nil && *change.Environment != "" {
		environment = *change.Environment
	}
	if change.SecretPath != "" {
		secretPath = change.SecretPath
	}
	return environment, secretPath
}

// Retarget applies change with env as the new source environment. Metadata keys are merged
// over the stored ones.
func (i *Integration) Retarget(change *Retarget, env Environment) {
	i.Environment = env
	i.SecretPath = change.SecretPath
	setIfPresent(&i.App, change.App)
	setIfPresent(&i.AppID, change.AppID)
	setIfPresent(&i.TargetEnvironment, change.TargetEnvironment)
	setIfPresent(&i.Owner, change.Owner)
	setIfPresent(&i.Region, change.Region)
	setIfPresent(&i.Path, change.Path)
	if change.IsActive != nil {
		i.IsActive = *change.IsActive
	}
	merged := make(map[string]any, len(i.Metadata)+len(change.Metadata))
	for k, v := range i.Metadata {
		merged[k] = v
	}
	for k, v := range change.Metadata {
		merged[k] = v
	}
	i.Metadata = merged
}

func setIfPresent(field **string, value *string) {
	if value != nil {
		v := *value
		*field = &v
	}
}

// UsesAWSRole reports whether the integration may authenticate by assuming an IAM role.
func (i *Integration) UsesAWSRole() bool {
	return i.Kind == KindAWSSecretManager || i.Kind == KindAWSParameterStore
}

// DisplayMetadata is the metadata shown when reading one integration: the region and the assumed
// IAM role's name are folded in so the dashboard form can prefill them.
func (i *Integration) DisplayMetadata(awsIAMRole *string) map[string]any {
	if (i.Region == nil || *i.Region == "") && awsIAMRole == nil {
		return i.Metadata
	}
	shown := make(map[string]any, len(i.Metadata)+2)
	for k, v := range i.Metadata {
		shown[k] = v
	}
	if i.Region != nil && *i.Region != "" {
		shown["region"] = *i.Region
	}
	if awsIAMRole != nil {
		shown["awsIamRole"] = *awsIAMRole
	}
	return shown
}

// RoleName returns the role name of an IAM role ARN ("arn:aws:iam::1:role/name" gives "name");
// false when the ARN names no role.
func RoleName(arn string) (string, bool) {
	_, role, found := strings.Cut(arn, ":role/")
	if !found {
		return "", false
	}
	if i := strings.Index(role, ":role/"); i >= 0 {
		role = role[:i]
	}
	return role, true
}
