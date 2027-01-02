package sqlfilter

// RootOrgID is a scalar subquery for the root organization of the organization bound to
// orgPlaceholder ("@orgId"): the organization itself unless it is a sub-organization.
func RootOrgID(orgPlaceholder string) string {
	return `(SELECT COALESCE("rootOrgId", "id") FROM "organizations" WHERE "id" = ` + orgPlaceholder + `)`
}

// OrgTreeIDs is a subquery for the ids of the root organization and all its sub-organizations.
// Quotas count over the tree because plans resolve at the root: scoping a counter to one
// organization would hand the full allowance to each sub-organization.
func OrgTreeIDs(orgPlaceholder string) string {
	root := RootOrgID(orgPlaceholder)
	return `(SELECT "id" FROM "organizations" WHERE "id" = ` + root + ` OR "rootOrgId" = ` + root + `)`
}
