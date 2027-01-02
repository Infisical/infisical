package models

import (
	"strings"

	"github.com/google/uuid"
)

// Versions of external_kms.providerInputsVersion.
const (
	// ProviderInputsVersionLegacy rows may send an external ID the operator chose.
	ProviderInputsVersionLegacy = 1
	// ProviderInputsVersionOrgBoundExternalID rows always send the org ID as the AWS external ID.
	ProviderInputsVersionOrgBoundExternalID = 2

	projectIDMaxLength = 36
)

// AwsProviderInputs is an AWS external KMS's inputs together with the org they
// belong to. The external ID sent to sts:AssumeRole must be the org ID, so one
// org cannot make Infisical assume a role that trusts another org (confused deputy).
type AwsProviderInputs struct {
	orgID   string
	inputs  AwsInputs
	version int
}

func isOrgID(externalID, orgID string) bool { return strings.EqualFold(externalID, orgID) }

func bindAwsInputsToOrg(inputs AwsInputs, orgID string) (AwsInputs, error) {
	if inputs.Credential.Type != AwsCredentialAssumeRole {
		return inputs, nil
	}
	externalID := inputs.Credential.Data.ExternalID
	if externalID == nil || *externalID == "" || isOrgID(*externalID, orgID) {
		inputs.Credential.Data.ExternalID = &orgID
		return inputs, nil
	}
	return AwsInputs{}, ruleViolation("The AWS external ID must be your organization ID (%s). Set the sts:ExternalId condition in the IAM role's trust policy to your organization ID and use the same value here.", orgID)
}

func NewAwsProviderInputs(orgID string, inputs AwsInputs) (*AwsProviderInputs, error) {
	bound, err := bindAwsInputsToOrg(inputs, orgID)
	if err != nil {
		return nil, err
	}
	return &AwsProviderInputs{orgID: orgID, inputs: bound, version: ProviderInputsVersionOrgBoundExternalID}, nil
}

func RestoreAwsProviderInputs(orgID string, inputs AwsInputs, version int) *AwsProviderInputs {
	return &AwsProviderInputs{orgID: orgID, inputs: inputs, version: version}
}

func (p *AwsProviderInputs) Inputs() AwsInputs { return p.inputs }
func (p *AwsProviderInputs) Version() int      { return p.version }
func (p *AwsProviderInputs) isLegacy() bool    { return p.version == ProviderInputsVersionLegacy }

func sameAwsCredential(a, b AwsCredential) bool {
	if a.Type != b.Type || a.Data.AccessKey != b.Data.AccessKey || a.Data.SecretKey != b.Data.SecretKey || a.Data.AssumeRoleArn != b.Data.AssumeRoleArn {
		return false
	}
	if (a.Data.ExternalID == nil) != (b.Data.ExternalID == nil) {
		return false
	}
	return a.Data.ExternalID == nil || *a.Data.ExternalID == *b.Data.ExternalID
}

// WithChanges keeps a legacy row legacy while its credential is untouched, so
// editing a region does not break a role that trusts the old external ID.
func (p *AwsProviderInputs) WithChanges(updated AwsInputs) (*AwsProviderInputs, error) {
	if p.isLegacy() && sameAwsCredential(p.inputs.Credential, updated.Credential) {
		return &AwsProviderInputs{orgID: p.orgID, inputs: updated, version: ProviderInputsVersionLegacy}, nil
	}
	return NewAwsProviderInputs(p.orgID, updated)
}

// ToProviderInputs is what the AWS client is built from.
func (p *AwsProviderInputs) ToProviderInputs() (AwsInputs, error) {
	if p.isLegacy() {
		return p.inputs, nil
	}
	return bindAwsInputsToOrg(p.inputs, p.orgID)
}

func (p *AwsProviderInputs) legacyExternalID() (string, bool) {
	if !p.isLegacy() || p.inputs.Credential.Type != AwsCredentialAssumeRole {
		return "", false
	}
	if p.inputs.Credential.Data.ExternalID == nil {
		return "", true
	}
	return *p.inputs.Credential.Data.ExternalID, true
}

func (p *AwsProviderInputs) HasLegacyExternalID() bool {
	externalID, ok := p.legacyExternalID()
	return ok && (externalID == "" || !isOrgID(externalID, p.orgID))
}

type LegacyExternalIDCheck struct {
	ExternalID        string
	MayBeOrganization bool
}

// LegacyExternalIDToCheck returns the external ID a legacy row sends when it
// could be another org's ID or one of its project IDs; nil when it cannot.
func (p *AwsProviderInputs) LegacyExternalIDToCheck() *LegacyExternalIDCheck {
	externalID, ok := p.legacyExternalID()
	if !ok || externalID == "" || isOrgID(externalID, p.orgID) || utf16Length(externalID) > projectIDMaxLength {
		return nil
	}
	_, err := uuid.Parse(externalID)
	return &LegacyExternalIDCheck{ExternalID: externalID, MayBeOrganization: err == nil && len(externalID) == 36}
}

// AssertNotForeign takes what the lookup of the legacy external ID found.
// projectOrgID is empty when no project has that ID.
func (p *AwsProviderInputs) AssertNotForeign(isOrganization bool, projectOrgID string) error {
	if !isOrganization && (projectOrgID == "" || projectOrgID == p.orgID) {
		return nil
	}
	return ruleViolation("This AWS external KMS sends an external ID that belongs to another Infisical organization or one of its projects. Update its credentials to use your organization ID (%s), and require the same value in the IAM role's trust policy.", p.orgID)
}
