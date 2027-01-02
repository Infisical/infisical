package permission

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log/slog"
	"time"

	"github.com/google/uuid"
	"github.com/infisical/gocasl"
	"github.com/jackc/pgx/v5"

	accesscontrol "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg"
)

// ActionProjectType scopes the permission check to a specific project type.
type ActionProjectType string

const (
	ActionProjectTypeSecretManager      ActionProjectType = "secret-manager"
	ActionProjectTypeCertificateManager ActionProjectType = "certificate-manager"
	ActionProjectTypeKMS                ActionProjectType = "kms"
	ActionProjectTypeSecretScanning     ActionProjectType = "secret-scanning"
	ActionProjectTypeAny                ActionProjectType = "any"
)

// GetProjectPermissionArgs holds the input for a project-level permission check.
type GetProjectPermissionArgs struct {
	Actor             auth.ActorType
	ActorID           uuid.UUID
	ProjectID         string // text in DB
	ActorAuthMethod   auth.ActorAuthMethod
	ActorOrgID        uuid.UUID
	ActionProjectType ActionProjectType
}

// ProjectPermission is the resolved permission set for a project-level actor.
type ProjectPermission struct {
	Ability *gocasl.Ability
	// Rules is the same permission evaluated exactly as the TS backend does: the last matching rule
	// decides, and a check without fields passes when any rule for the subject could allow it. Prefer
	// it over Ability, whose forbid rules always win.
	Rules *casl.Ability
}

// Membership represents a project membership entry with its assigned roles.
type Membership struct {
	ID    uuid.UUID
	Roles []MembershipRole
}

// MembershipRole is a single role assignment within a membership.
type MembershipRole struct {
	Role           string
	CustomRoleSlug string
}

// GetProjectPermissionResult holds the output of a project-level permission check.
type GetProjectPermissionResult struct {
	Permission            ProjectPermission
	Memberships           []Membership
	HasProjectEnforcement func(check string) bool
}

// HasRole reports whether any membership includes the given role slug.
func (r *GetProjectPermissionResult) HasRole(role string) bool {
	for _, membership := range r.Memberships {
		for _, membershipRole := range membership.Roles {
			if membershipRole.Role == role || membershipRole.CustomRoleSlug == role {
				return true
			}
		}
	}
	return false
}

// Deps holds the dependencies for the permission shared service.
type Deps struct {
	DB     pg.DB
	Grants ProjectGrants
}

// ProjectGrants reads what an actor holds in a project: memberships (its own and its groups'), roles,
// additional privileges and identity attributes.
type ProjectGrants interface {
	GetCachedProjectGrants(ctx context.Context, actor accesscontrol.Actor, orgID uuid.UUID, projectID string) (accesscontrol.ActorGrants, error)
}

// Service provides project and org permission checks.
type Service struct {
	logger *slog.Logger
	db     pg.DB
	grants ProjectGrants
}

// NewService creates a new permission service instance.
func NewService(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{
		logger: logger.With(slog.String("service", "permission")),
		db:     deps.DB,
		grants: deps.Grants,
	}
}

// GetProjectPermission resolves the effective permissions for an actor within a project.
// Exact port of permission-service.ts:403-573.
func (p *Service) GetProjectPermission(ctx context.Context, args *GetProjectPermissionArgs) (*GetProjectPermissionResult, error) {
	// 1. SERVICE actor → delegate to service token path
	if args.Actor == auth.ActorTypeService {
		return p.getServiceTokenProjectPermission(ctx, args.ActorID.String(), args.ProjectID, args.ActorOrgID, args.ActionProjectType)
	}

	// 2. Assumed privilege check — allows users to assume another actor's privileges.
	// Port of permission-service.ts:482-492.
	if assumed := auth.AssumedPrivilegeFromContext(ctx); assumed != nil {
		if args.Actor == auth.ActorTypeUser &&
			args.ActorID == assumed.RequesterID &&
			args.ProjectID == assumed.ProjectID {
			args.Actor = assumed.ActorType
			args.ActorID = assumed.ActorID
		}
	}

	// 3. Validate actor type
	if args.Actor != auth.ActorTypeUser && args.Actor != auth.ActorTypeIdentity {
		return nil, errutil.BadRequest("Invalid actor provided").WithErrf("GetProjectPermission: unsupported actor type %s", args.Actor)
	}

	memoKey := projectMemoKey{
		projectID: args.ProjectID, actor: args.Actor, actorID: args.ActorID, authMethod: args.ActorAuthMethod,
		projectType: args.ActionProjectType, orgID: args.ActorOrgID,
	}
	return memoize(ctx, memoKey, func() (*GetProjectPermissionResult, error) {
		return p.resolveProjectPermission(ctx, args)
	})
}

func (p *Service) resolveProjectPermission(ctx context.Context, args *GetProjectPermissionArgs) (*GetProjectPermissionResult, error) {

	// 4. Find project
	projectDetails, err := p.findProjectByID(ctx, args.ProjectID)
	if err != nil {
		return nil, errutil.DatabaseErr("finding project").WithErrf("GetProjectPermission(projectId=%s): %w", args.ProjectID, err)
	}
	if projectDetails == nil {
		return nil, errutil.NotFound("Project with %s not found", args.ProjectID).WithErrf("GetProjectPermission: project not found in DB")
	}

	// 5. Org ownership
	if projectDetails.OrgID != args.ActorOrgID {
		return nil, errutil.Forbidden("This project does not belong to your selected organization.").WithErrf("GetProjectPermission(projectId=%s): org mismatch projectOrg=%s actorOrg=%s", args.ProjectID, projectDetails.OrgID, args.ActorOrgID)
	}

	// 6. ActionProjectType check
	if args.ActionProjectType != ActionProjectTypeAny && ActionProjectType(projectDetails.Type) != args.ActionProjectType {
		return nil, errutil.BadRequest(
			"The project is of type %s. Operations of type %s are not allowed.",
			projectDetails.Type, string(args.ActionProjectType),
		).WithErrf("GetProjectPermission(projectId=%s): type mismatch", args.ProjectID)
	}

	// 7. Read what the actor holds in the project, served from the grants cache
	grants, err := p.grants.GetCachedProjectGrants(ctx, grantHolder(args.Actor, args.ActorID), projectDetails.OrgID, args.ProjectID)
	if err != nil {
		return nil, errutil.DatabaseErr("getting project permission").WithErrf("GetProjectPermission(projectId=%s, actorId=%s): %w", args.ProjectID, args.ActorID, err)
	}

	// 8. Empty check
	if !grants.HasMembership() {
		return nil, errutil.Forbidden(
			"You are not a member of this project with ID %s. Please assign this %s to the project with the appropriate permissions, then try again.",
			args.ProjectID, string(args.Actor),
		).WithErrf("GetProjectPermission(projectId=%s, actorId=%s): no membership found", args.ProjectID, args.ActorID)
	}

	// 9. Active roles and privileges; expired temporary ones grant nothing
	permissionFromRoles := rolesFromGrants(grants.Active(time.Now()))

	// 10. TODO(go): SSO enforcement — validate SSO requirements and bypass permissions.
	// Port of permission-service.ts:508-516 (validateOrgSSO) and L377-396 (canBypassSso).
	// Implementation requires:
	// - validateOrgSSO function checking orgAuthEnforced, googleSsoAuthEnforced, bypassOrgAuthEnabled
	// - Org-level permission check for SSO bypass capability
	// - Only applies to auth.ActorTypeUser

	// 11. Build rules
	rules, parseErrors := buildProjectPermissionRules(permissionFromRoles)
	for _, parseErr := range parseErrors {
		p.logger.WarnContext(ctx, "custom role permission parse failed (fail-closed: role contributes no rules)",
			slog.String("projectId", args.ProjectID),
			slog.Any("error", parseErr))
	}

	// 12. Marshal rules to JSON
	rulesJSON, err := json.Marshal(rules)
	if err != nil {
		return nil, errutil.InternalServer("Failed to marshal permission rules").WithErrf("GetProjectPermission: %w", err)
	}

	// 13. Fetch username
	var username string
	if args.Actor == auth.ActorTypeUser {
		username, err = p.findUserUsername(ctx, args.ActorID)
		if err != nil {
			return nil, errutil.DatabaseErr("finding user username").WithErrf("GetProjectPermission(userId=%s): %w", args.ActorID, err)
		}
	} else {
		username, err = p.findIdentityName(ctx, args.ActorID)
		if err != nil {
			return nil, errutil.DatabaseErr("finding identity name").WithErrf("GetProjectPermission(identityId=%s): %w", args.ActorID, err)
		}
	}

	// 14. Build template vars with metadata
	metadataMap := grants.AttributeMap()

	// 15. Build identity auth info for template vars (OIDC/Kubernetes/AWS claims)
	// Port of permission-service.ts:528-532.
	identityAuthMap := buildIdentityAuthMap(ctx, args.ActorID)

	vars := map[string]any{
		"identity": map[string]any{
			"id":       args.ActorID.String(),
			"username": username,
			"metadata": metadataMap,
			"auth":     identityAuthMap,
		},
	}

	// 16. Interpolate Handlebars templates in rules JSON with actual values
	rulesStr := InterpolateRulesJSON(string(rulesJSON), vars)

	// 17. Load ability from interpolated JSON
	ability, err := gocasl.LoadFromJSON([]byte(rulesStr), gocasl.LoadOptions{
		FieldOps: PermissionFieldOps(),
	})
	if err != nil {
		return nil, errutil.InternalServer("Failed to load permission rules").WithErrf("GetProjectPermission: %w", err)
	}

	faithful, err := faithfulAbility(rulesJSON, casl.TemplateIdentity{
		ID: args.ActorID.String(), Username: username, Metadata: metadataMap, Auth: identityAuthMap,
	})
	if err != nil {
		return nil, errutil.InternalServer("Failed to load permission rules").WithErrf("GetProjectPermission: %w", err)
	}

	// 18. Build memberships for result
	memberships := membershipsFromGrants(grants)

	return &GetProjectPermissionResult{
		Permission:            ProjectPermission{Ability: ability, Rules: faithful},
		Memberships:           memberships,
		HasProjectEnforcement: checkProjectEnforcement(projectDetails),
	}, nil
}

// getServiceTokenProjectPermission handles service token permission resolution.
// Port of permission-service.ts:310-348.
func (p *Service) getServiceTokenProjectPermission(
	ctx context.Context,
	serviceTokenID string,
	projectID string,
	actorOrgID uuid.UUID,
	actionProjectType ActionProjectType,
) (*GetProjectPermissionResult, error) {
	// 1. Find service token
	serviceToken, err := p.findServiceTokenByID(ctx, serviceTokenID)
	if err != nil {
		return nil, errutil.DatabaseErr("finding service token").WithErrf("getServiceTokenProjectPermission(tokenId=%s): %w", serviceTokenID, err)
	}
	if serviceToken == nil {
		return nil, errutil.NotFound("Service token with ID '%s' not found", serviceTokenID).WithErrf("getServiceTokenProjectPermission: token not found in DB")
	}

	// 2. Verify project linked
	serviceTokenProject, err := p.findProjectByID(ctx, serviceToken.ProjectID)
	if err != nil {
		return nil, errutil.DatabaseErr("finding service token project").WithErrf("getServiceTokenProjectPermission(projectId=%s): %w", serviceToken.ProjectID, err)
	}
	if serviceTokenProject == nil {
		return nil, errutil.BadRequest("Service token not linked to a project").WithErrf("getServiceTokenProjectPermission(tokenId=%s): project not found", serviceTokenID)
	}

	// 3. Verify projectId match
	if serviceToken.ProjectID != projectID {
		return nil, errutil.Forbidden("Service token not a part of the specified project with ID %s", projectID).WithErrf("getServiceTokenProjectPermission(tokenId=%s): project mismatch tokenProject=%s requestedProject=%s", serviceTokenID, serviceToken.ProjectID, projectID)
	}

	// 4. Verify orgId match
	if serviceTokenProject.OrgID != actorOrgID {
		return nil, errutil.Forbidden("Service token not a part of the specified organization with ID %s", actorOrgID.String()).WithErrf("getServiceTokenProjectPermission(tokenId=%s): org mismatch", serviceTokenID)
	}

	// 5. Verify actionProjectType match
	if actionProjectType != ActionProjectTypeAny && ActionProjectType(serviceTokenProject.Type) != actionProjectType {
		return nil, errutil.BadRequest(
			"The project is of type %s. Operations of type %s are not allowed.",
			serviceTokenProject.Type, string(actionProjectType),
		).WithErrf("getServiceTokenProjectPermission(tokenId=%s): type mismatch", serviceTokenID)
	}

	// 6. Parse scopes and build rules
	var scopes []ServiceTokenScope
	if err := json.Unmarshal([]byte(serviceToken.Scopes), &scopes); err != nil {
		return nil, errutil.InternalServer("Failed to parse service token scopes").WithErrf("getServiceTokenProjectPermission: %w", err)
	}

	rules := buildServiceTokenProjectPermission(scopes, serviceToken.Permissions)

	// 7. Load ability from JSON
	rulesJSON, err := json.Marshal(rules)
	if err != nil {
		return nil, errutil.InternalServer("Failed to marshal service token rules").WithErrf("getServiceTokenProjectPermission: %w", err)
	}

	ability, err := gocasl.LoadFromJSON(rulesJSON, gocasl.LoadOptions{
		FieldOps: PermissionFieldOps(),
	})
	if err != nil {
		return nil, errutil.InternalServer("Failed to load service token rules").WithErrf("getServiceTokenProjectPermission: %w", err)
	}

	faithful, err := faithfulAbility(rulesJSON, casl.TemplateIdentity{})
	if err != nil {
		return nil, errutil.InternalServer("Failed to load service token rules").WithErrf("getServiceTokenProjectPermission: %w", err)
	}

	return &GetProjectPermissionResult{
		Permission:            ProjectPermission{Ability: ability, Rules: faithful},
		Memberships:           nil,
		HasProjectEnforcement: checkProjectEnforcement(serviceTokenProject),
	}, nil
}

// grantHolder names the request's actor the way Access Control stores it.
func grantHolder(actorType auth.ActorType, actorID uuid.UUID) accesscontrol.Actor {
	kind := accesscontrol.ActorUser
	if actorType == auth.ActorTypeIdentity {
		kind = accesscontrol.ActorIdentity
	}
	return accesscontrol.Actor{Kind: kind, ID: actorID}
}

// rolesFromGrants names each grant for buildProjectPermissionRules: a built-in role by its slug, a
// custom role or an additional privilege by its packed rules.
func rolesFromGrants(grants []accesscontrol.Grant) []roleWithPermissions {
	roles := make([]roleWithPermissions, 0, len(grants))
	for _, grant := range grants {
		if slug, isBuiltIn := grant.BuiltInSlug(); isBuiltIn {
			roles = append(roles, roleWithPermissions{Role: slug})
			continue
		}
		role := roleWithPermissions{Role: project.RoleCustom}
		if packed := grant.PackedRules(); len(packed) > 0 {
			permissions := string(packed)
			role.Permissions = &permissions
		}
		roles = append(roles, role)
	}
	return roles
}

// membershipsFromGrants lists every membership with all its roles, expired ones included, as HasRole
// has always read them.
func membershipsFromGrants(grants accesscontrol.ActorGrants) []Membership {
	held := grants.Memberships()
	memberships := make([]Membership, 0, len(held))
	for _, heldMembership := range held {
		membership := Membership{ID: heldMembership.ID()}
		for _, role := range heldMembership.Roles() {
			record := role.Record()
			membership.Roles = append(membership.Roles, MembershipRole{Role: record.Role, CustomRoleSlug: record.CustomRoleSlug})
		}
		memberships = append(memberships, membership)
	}
	return memberships
}

// checkProjectEnforcement returns a function that checks project-level enforcements.
func checkProjectEnforcement(projectDetails *projectDetail) func(string) bool {
	return func(enforcement string) bool {
		if enforcement == "enforceEncryptedSecretManagerSecretMetadata" {
			return projectDetails.EnforceEncryptedSecretManagerSecretMetadata
		}
		return false
	}
}

// buildIdentityAuthMap extracts identity auth info (OIDC/Kubernetes/AWS claims) from Identity
// for use in permission template variable interpolation.
// Port of permission-service.ts:528-532.
func buildIdentityAuthMap(ctx context.Context, actorID uuid.UUID) map[string]any {
	identity, err := auth.IdentityFromContext(ctx)
	if err != nil || identity.IdentityAuthInfo == nil {
		return map[string]any{}
	}

	authInfo := identity.IdentityAuthInfo
	if authInfo.IdentityID != actorID {
		return map[string]any{}
	}

	result := make(map[string]any)

	if authInfo.OIDC != nil && len(authInfo.OIDC.Claims) > 0 {
		result["oidc"] = authInfo.OIDC.Claims
	}

	if authInfo.Kubernetes != nil {
		result["kubernetes"] = map[string]string{
			"namespace": authInfo.Kubernetes.Namespace,
			"name":      authInfo.Kubernetes.Name,
		}
	}

	if authInfo.AWS != nil {
		result["aws"] = map[string]string{
			"accountId":    authInfo.AWS.AccountID,
			"arn":          authInfo.AWS.ARN,
			"userId":       authInfo.AWS.UserID,
			"partition":    authInfo.AWS.Partition,
			"service":      authInfo.AWS.Service,
			"resourceType": authInfo.AWS.ResourceType,
			"resourceName": authInfo.AWS.ResourceName,
		}
	}

	return result
}

// projectDetail holds project info needed by the permission service.
type projectDetail struct {
	ID                                          string
	Name                                        string
	Slug                                        string
	OrgID                                       uuid.UUID
	Type                                        string
	EnforceEncryptedSecretManagerSecretMetadata bool
}

// serviceTokenDetail holds service token info needed by the permission service.
type serviceTokenDetail struct {
	ID          string
	ProjectID   string
	ExpiresAt   *time.Time
	Scopes      string
	Permissions []string
}

// findProjectByID returns basic project details needed for permission checks.
func (s *Service) findProjectByID(ctx context.Context, projectID string) (*projectDetail, error) {
	query := `
		SELECT id, name, slug, "orgId", type, "enforceEncryptedSecretManagerSecretMetadata"
		FROM projects
		WHERE id = @projectID
	`
	args := pgx.NamedArgs{"projectID": projectID}

	row := s.db.Replica().QueryRow(ctx, query, args)

	var id, name, slug string
	var orgID uuid.UUID
	var projectType sql.Null[string]
	var enforceEncrypted sql.Null[bool]

	err := row.Scan(&id, &name, &slug, &orgID, &projectType, &enforceEncrypted)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}

	return &projectDetail{
		ID:    id,
		Name:  name,
		Slug:  slug,
		OrgID: orgID,
		Type:  projectType.V,
		EnforceEncryptedSecretManagerSecretMetadata: enforceEncrypted.Valid && enforceEncrypted.V,
	}, nil
}

// findUserUsername returns the username for a user by ID.
func (s *Service) findUserUsername(ctx context.Context, userID uuid.UUID) (string, error) {
	query := `SELECT username FROM users WHERE id = @userID`
	args := pgx.NamedArgs{"userID": userID}

	var username string
	err := s.db.Replica().QueryRow(ctx, query, args).Scan(&username)
	if err != nil {
		return "", err
	}
	return username, nil
}

// findIdentityName returns the name for an identity by ID.
func (s *Service) findIdentityName(ctx context.Context, identityID uuid.UUID) (string, error) {
	query := `SELECT name FROM identities WHERE id = @identityID`
	args := pgx.NamedArgs{"identityID": identityID}

	var name string
	err := s.db.Replica().QueryRow(ctx, query, args).Scan(&name)
	if err != nil {
		return "", err
	}
	return name, nil
}

// findServiceTokenByID returns service token details needed for permission checks.
func (s *Service) findServiceTokenByID(ctx context.Context, tokenID string) (*serviceTokenDetail, error) {
	query := `
		SELECT id, "projectId", "expiresAt", scopes, permissions
		FROM service_tokens
		WHERE id = @tokenID
	`
	args := pgx.NamedArgs{"tokenID": tokenID}

	row := s.db.Replica().QueryRow(ctx, query, args)

	var id, projectID, scopes string
	var expiresAt sql.Null[time.Time]
	var permissions []string

	err := row.Scan(&id, &projectID, &expiresAt, &scopes, &permissions)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}

	detail := &serviceTokenDetail{
		ID:          id,
		ProjectID:   projectID,
		Scopes:      scopes,
		Permissions: permissions,
	}
	if expiresAt.Valid {
		detail.ExpiresAt = &expiresAt.V
	}
	return detail, nil
}
