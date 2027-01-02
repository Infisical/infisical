# Sourced by instance-admin.sh (ADMIN_ROUTES=port/parity/admin-console.sh) with $AUTH set to the admin's session.
echo "== identities"
req GET '/api/v1/admin/identity-management/identities?limit=5' '' -H "$AUTH" >/dev/null
req GET '/api/v1/admin/identity-management/identities?limit=500' '' -H "$AUTH" >/dev/null
req DELETE /api/v1/admin/identity-management/identities/00000000-0000-0000-0000-000000000000/super-admin-access '' -H "$AUTH" >/dev/null

echo "== encryption"
req GET /api/v1/admin/encryption-strategies '' -H "$AUTH" >/dev/null
req PATCH /api/v1/admin/encryption-strategies '{"strategy":"NOPE"}' -H "$AUTH" >/dev/null
req PATCH /api/v1/admin/encryption-strategies '{"strategy":"SOFTWARE"}' -H "$AUTH" >/dev/null
req GET /api/v1/admin/encryption/root-key '' -H "$AUTH" >/dev/null
req GET '/api/v1/admin/encryption/root-key/rotations?limit=0' '' -H "$AUTH" >/dev/null
req GET /api/v1/admin/encryption/root-key/rotations '' -H "$AUTH" >/dev/null
req DELETE /api/v1/admin/encryption/root-key/staged '{"label":"missing"}' -H "$AUTH" >/dev/null
req DELETE /api/v1/admin/encryption/root-key/expiring '{"label":"missing"}' -H "$AUTH" >/dev/null
req PATCH /api/v1/admin/encryption/root-key/rotations/missing '{"name":"x"}' -H "$AUTH" >/dev/null
req PATCH /api/v1/admin/encryption/root-key/rotations/missing '{}' -H "$AUTH" >/dev/null

echo "== organizations"
req GET /api/v1/admin/organization-management/organizations '' -H "$AUTH" >/dev/null
req GET '/api/v1/admin/organization-management/organizations?searchTerm=parity&limit=1' '' -H "$AUTH" >/dev/null
req GET '/api/v1/admin/organization-management/organizations?searchTerm=nomatch_' '' -H "$AUTH" >/dev/null
req GET '/api/v1/admin/organization-management/organizations?limit=500' '' -H "$AUTH" >/dev/null
req POST "/api/v1/admin/organization-management/organizations/$ORG_ID/access" '' -H "$AUTH" >/dev/null
req POST /api/v1/admin/organization-management/organizations/00000000-0000-0000-0000-000000000000/access '' -H "$AUTH" >/dev/null
req DELETE /api/v1/admin/organization-management/organizations/00000000-0000-0000-0000-000000000000 '' -H "$AUTH" >/dev/null
