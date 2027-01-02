package models

type InstanceType string

const (
	InstanceTypeOnPrem InstanceType = "self-hosted"
	// InstanceTypeEnterpriseOnPrem is a self-hosted online license: features come from License Server v2.
	InstanceTypeEnterpriseOnPrem        InstanceType = "enterprise-self-hosted"
	InstanceTypeEnterpriseOnPremOffline InstanceType = "enterprise-self-hosted-offline"
	InstanceTypeCloud                   InstanceType = "cloud"
)

// InstanceFeature is a flag that belongs to the instance's license, not to an org's plan.
type InstanceFeature string

const (
	InstanceFeatureFips                   InstanceFeature = "fips"
	InstanceFeatureInstanceUserManagement InstanceFeature = "instanceUserManagement"
)

// InstanceEntitlements is what this instance is licensed for.
type InstanceEntitlements struct {
	instanceType InstanceType
	plan         *Plan
	// Only set on an offline license.
	offlineLicenseID string
}

// RestoreInstanceEntitlements takes the instance features: the plan fields plus the instance flags.
func RestoreInstanceEntitlements(instanceType InstanceType, features map[string]any, offlineLicenseID string) (*InstanceEntitlements, error) {
	plan, err := RestorePlan(features)
	if err != nil {
		return nil, err
	}
	return &InstanceEntitlements{instanceType: instanceType, plan: plan, offlineLicenseID: offlineLicenseID}, nil
}

func (e *InstanceEntitlements) InstanceType() InstanceType { return e.instanceType }

func (e *InstanceEntitlements) LicenseID() string {
	if e.offlineLicenseID == "" {
		return "unknown"
	}
	return e.offlineLicenseID
}

func (e *InstanceEntitlements) Has(feature InstanceFeature) bool {
	return truthy(e.plan.features[string(feature)])
}

func (e *InstanceEntitlements) IsCloud() bool { return e.instanceType == InstanceTypeCloud }

// Plan keeps the instance flags on purpose: the admin console reads instanceUserManagement from the org's plan.
func (e *InstanceEntitlements) Plan() *Plan { return e.plan }
