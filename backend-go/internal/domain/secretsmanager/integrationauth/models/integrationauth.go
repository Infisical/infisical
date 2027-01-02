// Package models holds the authorization a legacy native integration uses to reach its provider:
// the provider kind, where it lives, and the credentials sealed for its project.
//
// A credential is sealed either with the project's KMS data key (projects on the v3 bridge) or
// with the legacy project bot key; the two forms live in separate columns and a change of one form
// never touches the other, as in the TS service.
package models

import (
	"maps"
	"time"
)

// Kind is the integration slug stored in the integration column.
type Kind string

const (
	KindAzureKeyVault           Kind = "azure-key-vault"
	KindAWSParameterStore       Kind = "aws-parameter-store"
	KindAWSSecretManager        Kind = "aws-secret-manager"
	KindGCPSecretManager        Kind = "gcp-secret-manager"
	KindHeroku                  Kind = "heroku"
	KindVercel                  Kind = "vercel"
	KindNetlify                 Kind = "netlify"
	KindGitHub                  Kind = "github"
	KindGitLab                  Kind = "gitlab"
	KindRender                  Kind = "render"
	KindRailway                 Kind = "railway"
	KindFlyio                   Kind = "flyio"
	KindLaravelForge            Kind = "laravel-forge"
	KindCircleCI                Kind = "circleci"
	KindDatabricks              Kind = "databricks"
	KindTravisCI                Kind = "travisci"
	KindTeamCity                Kind = "teamcity"
	KindSupabase                Kind = "supabase"
	KindCheckly                 Kind = "checkly"
	KindQovery                  Kind = "qovery"
	KindTerraformCloud          Kind = "terraform-cloud"
	KindHashiCorpVault          Kind = "hashicorp-vault"
	KindCloudflarePages         Kind = "cloudflare-pages"
	KindCloudflareWorkers       Kind = "cloudflare-workers"
	KindBitbucket               Kind = "bitbucket"
	KindCodefresh               Kind = "codefresh"
	KindWindmill                Kind = "windmill"
	KindDigitalOceanAppPlatform Kind = "digital-ocean-app-platform"
	KindCloud66                 Kind = "cloud-66"
	KindNorthflank              Kind = "northflank"
	KindHasuraCloud             Kind = "hasura-cloud"
	KindRundeck                 Kind = "rundeck"
	KindAzureDevOps             Kind = "azure-devops"
	KindAzureAppConfiguration   Kind = "azure-app-configuration"
	KindOctopusDeploy           Kind = "octopus-deploy"
)

// Kinds lists every integration, in the order of the TS Integrations enum.
var Kinds = []Kind{
	KindAzureKeyVault, KindAWSParameterStore, KindAWSSecretManager, KindGCPSecretManager, KindHeroku,
	KindVercel, KindNetlify, KindGitHub, KindGitLab, KindRender, KindRailway, KindFlyio, KindLaravelForge,
	KindCircleCI, KindDatabricks, KindTravisCI, KindTeamCity, KindSupabase, KindCheckly, KindQovery,
	KindTerraformCloud, KindHashiCorpVault, KindCloudflarePages, KindCloudflareWorkers, KindBitbucket,
	KindCodefresh, KindWindmill, KindDigitalOceanAppPlatform, KindCloud66, KindNorthflank, KindHasuraCloud,
	KindRundeck, KindAzureDevOps, KindAzureAppConfiguration, KindOctopusDeploy,
}

// ParseKind returns the kind named by slug, and false when no integration has that slug.
func ParseKind(slug string) (Kind, bool) {
	for _, k := range Kinds {
		if string(k) == slug {
			return k, true
		}
	}
	return "", false
}

const (
	algorithm   = "aes-256-gcm"
	keyEncoding = "utf8"
)

// LegacyCiphertext is a value encrypted under the project bot key.
type LegacyCiphertext struct {
	Ciphertext string
	IV         string
	Tag        string
}

// Sealed is one credential in its stored forms. A freshly sealed value carries exactly one form.
type Sealed struct {
	KMS    []byte
	Legacy *LegacyCiphertext
}

func (s Sealed) IsEmpty() bool { return len(s.KMS) == 0 && s.Legacy == nil }

// overwrite replaces the form carried by with, leaving the other form as stored.
func (s *Sealed) overwrite(with Sealed) {
	if with.KMS != nil {
		s.KMS = with.KMS
	}
	if with.Legacy != nil {
		s.Legacy = with.Legacy
	}
}

// IntegrationAuth is one row of integration_auths.
type IntegrationAuth struct {
	ID              string
	ProjectID       string
	Integration     string
	TeamID          *string
	URL             *string
	Namespace       *string
	AccountID       *string
	Metadata        map[string]any
	Algorithm       string
	KeyEncoding     string
	AccessExpiresAt *time.Time
	Access          Sealed
	AccessID        Sealed
	Refresh         Sealed
	AWSRoleARN      Sealed
	CreatedAt       time.Time
	UpdatedAt       time.Time
}

// Target is where an authorization points, as given on create or update.
type Target struct {
	Kind      Kind
	Namespace *string
	URL       *string
}

// NewIntegrationAuth is an authorization for a project with no credentials yet.
func NewIntegrationAuth(projectID string, target Target) *IntegrationAuth {
	a := &IntegrationAuth{ProjectID: projectID, Algorithm: algorithm, KeyEncoding: keyEncoding}
	a.Retarget(target)
	return a
}

// Retarget points the authorization at target. Absent namespace and URL keep their stored values;
// a GCP Secret Manager authorization made from a key uses the service account auth method.
func (a *IntegrationAuth) Retarget(target Target) {
	a.Integration = string(target.Kind)
	if target.Namespace != nil {
		a.Namespace = target.Namespace
	}
	if target.URL != nil {
		a.URL = target.URL
	}
	a.Algorithm, a.KeyEncoding = algorithm, keyEncoding
	if target.Kind == KindGCPSecretManager {
		a.Metadata = map[string]any{"authMethod": "serviceAccount"}
	}
}

// SetAccessToken stores a personal access token; a KMS-sealed token replaces an assumed IAM role.
func (a *IntegrationAuth) SetAccessToken(token Sealed) {
	a.Access.overwrite(token)
	if token.KMS != nil {
		a.AWSRoleARN.KMS = nil
	}
}

// SetAccessID stores the key id paired with the access token; a KMS-sealed id replaces an assumed
// IAM role.
func (a *IntegrationAuth) SetAccessID(id Sealed) {
	a.AccessID.overwrite(id)
	if id.KMS != nil {
		a.AWSRoleARN.KMS = nil
	}
}

// SetAWSRoleARN stores the IAM role to assume; a KMS-sealed role replaces the access key pair.
func (a *IntegrationAuth) SetAWSRoleARN(arn Sealed) {
	a.AWSRoleARN.overwrite(arn)
	if arn.KMS != nil {
		a.Access.KMS, a.AccessID.KMS = nil, nil
	}
}

// CopyTo returns the authorization as a new one in another project, credentials and timestamps
// included, as the GitHub App duplicate flow needs.
func (a *IntegrationAuth) CopyTo(projectID string) *IntegrationAuth {
	c := *a
	c.ID = ""
	c.ProjectID = projectID
	c.Metadata = maps.Clone(a.Metadata)
	return &c
}
