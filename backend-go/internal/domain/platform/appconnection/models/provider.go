package models

// Name is the provider's display name, used in messages ("GitHub Connection ...").
// An unknown provider reads as its slug, so a row written by a newer release still renders.
func (p Provider) Name() string {
	if name, ok := providerNames[p]; ok {
		return name
	}
	return string(p)
}

// IsKnown reports whether this release knows the provider.
func (p Provider) IsKnown() bool {
	_, ok := providerNames[p]
	return ok
}

// RequiresEnterprisePlan reports whether the provider needs a plan with enterprise app connections.
func (p Provider) RequiresEnterprisePlan() bool { return enterpriseProviders[p] }

// Providers lists every provider this release knows, in no particular order.
func Providers() []Provider {
	all := make([]Provider, 0, len(providerNames))
	for p := range providerNames {
		all = append(all, p)
	}
	return all
}
