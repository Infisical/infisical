package models

import "slices"

// ProjectType is a product a project belongs to (ProjectType in the projects domain).
type ProjectType string

const ProjectTypeAgentVault ProjectType = "agent-vault"

// productsEnforcedOnCreate are refused on create too; the rest only filter the picker. Only add a
// product once nothing creates other connection types in it through the API.
var productsEnforcedOnCreate = []ProjectType{ProjectTypeAgentVault}

// ProductCatalog is which providers each product accepts. Products declare theirs at wiring time
// so this domain never imports them. A product with no entry accepts any provider.
type ProductCatalog struct {
	providersByProduct map[ProjectType][]Provider
}

func NewProductCatalog(declared map[ProjectType][]Provider) ProductCatalog {
	return ProductCatalog{providersByProduct: declared}
}

func (c ProductCatalog) Allows(provider Provider, projectType ProjectType) bool {
	if projectType == "" {
		return true
	}
	providers, declared := c.providersByProduct[projectType]
	return !declared || slices.Contains(providers, provider)
}

func (c ProductCatalog) RefusesOnCreate(provider Provider, projectType ProjectType) bool {
	return slices.Contains(productsEnforcedOnCreate, projectType) && !c.Allows(provider, projectType)
}
