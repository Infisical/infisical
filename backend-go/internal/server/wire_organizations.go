package server

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	accesscontrol "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	accesscontrolservice "github.com/infisical/api/internal/domain/platform/accesscontrol/service"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	organizationshandler "github.com/infisical/api/internal/domain/platform/organizations/handler"
	"github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	organizationsservice "github.com/infisical/api/internal/domain/platform/organizations/service"
	organizationsstore "github.com/infisical/api/internal/domain/platform/organizations/store"
	telemetrymodels "github.com/infisical/api/internal/domain/platform/telemetry/models"
	telemetryservice "github.com/infisical/api/internal/domain/platform/telemetry/service"
	"github.com/infisical/api/internal/platform/audit/auditwire"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/crypto/nanoid"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// OrganizationsServiceName is the name other domains Resolve the organizations service under.
const OrganizationsServiceName = "platform/organizations"

func init() {
	var handler *organizationshandler.Handler
	RegisterDomain(Domain{
		Name: OrganizationsServiceName,
		Build: func(ctx context.Context, w *Wiring) error {
			lifecycle := organizationLifecycle{w}
			svc := organizationsservice.New(ctx, w.Logger, &organizationsservice.Deps{
				Store:       organizationsstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Permission:  organizationPermission{w},
				Memberships: orgMembershipsReaching{db: w.Infra.DB},
				Tx:          pgtx.NewRunner(w.Infra.DB, organizationsstore.NewPostgres),
				Provisioner: lifecycle, Plans: lifecycle, SettingsRoles: lifecycle, Federation: lifecycle, SettingsCache: lifecycle,
				AdminAccess: lifecycle,
				IsCloud:     w.Infra.Config.IsCloud, SMTPConfigured: w.Infra.Config.IsSmtpConfigured,
				DefaultUserTokenExpiration: w.Infra.Config.JWTRefreshLifetime,
			})
			Provide(w, OrganizationsServiceName, svc)
			handler = organizationshandler.New(organizationshandler.Deps{
				Service: svc,
				Audit:   w.Services.Platform.AuditLog, CreatedEvents: lifecycle,
				SecureCookies: w.Infra.Config.HTTPSEnabled, IsCloud: w.Infra.Config.IsCloud, SiteURL: w.Infra.Config.SiteURL,
				SsoMethods: orgSsoMethods{db: w.Infra.DB},
				Projects:   orgPamProjects{db: w.Infra.DB},
				// The settings cache lives in Redis, so this instance drops what the recorder's instance reads.
				AuditLogSettings: auditwire.NewRecording(w.Logger, &auditwire.Infra{
					DB: w.Infra.DB, Redis: w.Infra.Redis, KeyStore: w.Infra.KeyStore,
					Queue: w.Infra.Queue, License: w.Infra.License, Config: w.Infra.Config,
				}),
			})
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/organization", handler.Register)
			w.Router.Route("/api/v2/organizations", handler.RegisterV2)
			w.Router.Route("/api/v2/users", handler.RegisterUsers)
		},
	})
}

type organizationPermission struct{ w *Wiring }

type organizationLifecycle struct{ w *Wiring }

func (a organizationLifecycle) GetPlan(ctx context.Context, orgID string) *licensemodels.Plan {
	return Resolve[*licenseservice.Service](a.w, licenseServiceName).GetPlan(ctx, orgID)
}

func (a organizationLifecycle) FindCustomOrgRoleID(ctx context.Context, orgID uuid.UUID, slug string) (*uuid.UUID, error) {
	role, err := Resolve[*accesscontrolservice.Roles](a.w, RolesServiceName).FindBySlug(ctx, accesscontrol.OrgRoles(orgID), slug)
	if err != nil || role == nil {
		return nil, err
	}
	id := role.ID()
	return &id, nil
}

// TODO(port): user-federation. Delegate SCIM authorization to its SSO settings service.
func (a organizationLifecycle) AuthorizeScimToggle(ctx context.Context, actor *auth.Identity, orgID uuid.UUID, enabled bool) error {
	if err := a.GetPlan(ctx, orgID.String()).AssertWithMessage(licensemodels.FeatureScim,
		"Failed to enable/disable SCIM provisioning due to plan restriction. Upgrade plan to enable/disable SCIM provisioning."); err != nil {
		return err
	}
	p, err := organizationPermission(a).GetOrgPermission(ctx, actor, orgID, orgpermission.ScopeParentOrganization)
	if err != nil {
		return err
	}
	if err := p.Assert(orgpermission.OrgActionEdit, orgpermission.SubjectScim, nil); err != nil {
		return err
	}
	var configured bool
	err = a.w.Infra.DB.Replica().QueryRow(ctx, `SELECT
		EXISTS (SELECT 1 FROM saml_configs WHERE "orgId" = o.id AND "isActive")
		OR EXISTS (SELECT 1 FROM oidc_configs WHERE "orgId" = o.id AND "isActive")
		FROM organizations o WHERE o.id = @id`, pgx.NamedArgs{"id": orgID}).Scan(&configured)
	if errors.Is(err, pgx.ErrNoRows) {
		return errutil.NotFound("Organization with ID '%s' not found", orgID)
	}
	if err != nil {
		return orgLifecycleDBError("authorize SCIM toggle", err)
	}
	if enabled && !configured {
		return errutil.BadRequest("Cannot enable SCIM when neither SAML or OIDC is configured.")
	}
	return nil
}

// TODO(port): projects. Replace the project directory query with the Projects service.
func (a organizationLifecycle) InvalidateOrgProjects(ctx context.Context, orgID uuid.UUID) error {
	rows, err := a.w.Infra.DB.Replica().Query(ctx, `SELECT id FROM projects WHERE "orgId" = @id AND "deleteAfter" IS NULL`, pgx.NamedArgs{"id": orgID})
	if err != nil {
		return orgLifecycleDBError("list projects", err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return orgLifecycleDBError("list projects", err)
	}
	cache := secretCache{db: a.w.Infra.DB, keyStore: a.w.Infra.KeyStore}
	for _, id := range ids {
		if err := cache.InvalidateProject(ctx, id); err != nil {
			return err
		}
	}
	return nil
}

func orgLifecycleDBError(operation string, err error) error {
	return errutil.DatabaseErr("Failed to %s", operation).WithErrf("organizations: %w", err)
}

func (a organizationLifecycle) transaction(tx *pgtx.Tx) pgtx.Runner[pgtx.Conn] {
	return pgtx.NewRunner(a.w.Infra.DB, func(c pgtx.Conn) pgtx.Conn { return c }).Within(tx)
}

// TODO(port): access-control. Use its transaction service to check accepted memberships.
func (a organizationLifecycle) CheckCreatorLimit(ctx context.Context, tx *pgtx.Tx, userID uuid.UUID) error {
	return a.transaction(tx).Run(ctx, func(ctx context.Context, conn pgtx.Conn, _ *pgtx.Tx) error {
		var locked bool
		err := conn.Writer().QueryRow(ctx, `SELECT pg_try_advisory_xact_lock(@key)`,
			pgx.NamedArgs{"key": keystore.AdvisoryLockHashText("create-organization:" + userID.String())}).Scan(&locked)
		if err != nil {
			return orgLifecycleDBError("lock organization creation", err)
		}
		if !locked {
			return errutil.Conflict("Another organization is already being created for your account. Try again in a moment.")
		}
		var joined bool
		err = conn.Writer().QueryRow(ctx, `SELECT EXISTS (
			SELECT 1 FROM organizations o JOIN memberships m ON m."scopeOrgId" = o.id
			WHERE o."rootOrgId" IS NULL AND o."createdByUserId" = @user AND m.scope = 'organization'
			  AND m."actorUserId" = @user AND m.status = 'accepted' AND m."isActive"
		)`, pgx.NamedArgs{"user": userID}).Scan(&joined)
		if err != nil {
			return orgLifecycleDBError("check organization creator limit", err)
		}
		if joined {
			return errutil.Conflict("You have already created an organization. Ask an administrator of an existing organization to invite you.")
		}
		return nil
	})
}

// TODO(port): access-control, projects, cert-manager, pam, secret-scanning. Use their transaction services.
func (a organizationLifecycle) Provision(ctx context.Context, tx *pgtx.Tx, orgID, userID uuid.UUID) error {
	return a.transaction(tx).Run(ctx, func(ctx context.Context, conn pgtx.Conn, _ *pgtx.Tx) error {
		db := conn.Writer()
		if err := insertOrgAdmin(ctx, db, pgx.NamedArgs{"scope": "organization", "org": orgID, "user": userID, "status": "accepted"}); err != nil {
			return err
		}
		products := []struct{ name, kind string }{
			{"Certificate Manager", "cert-manager"},
			{"Privileged Access Manager", "pam"},
			{"Secret Scanning", "secret-scanning"},
		}
		for _, product := range products {
			var projectID string
			err := db.QueryRow(ctx, `INSERT INTO projects (name, slug, type, "orgId", version, "pitVersionLimit")
				VALUES (@name, @slug, @kind, @org, 3, 10) RETURNING id`,
				pgx.NamedArgs{"name": product.name, "slug": accesscontrol.Slugify(product.kind + "-" + nanoid.AlphaNumeric(4)),
					"kind": product.kind, "org": orgID}).Scan(&projectID)
			if err != nil {
				return orgLifecycleDBError("bootstrap organization project", err)
			}
			if err := insertOrgAdmin(ctx, db, pgx.NamedArgs{"scope": "project", "org": orgID, "project": projectID, "user": userID}); err != nil {
				return err
			}
			switch product.kind {
			case "cert-manager":
				if err := seedOrganizationCertificatePolicies(ctx, db, orgID, projectID, userID); err != nil {
					return err
				}
			case "pam":
				if err := seedOrganizationPamTemplates(ctx, db, projectID); err != nil {
					return err
				}
			}
		}
		return nil
	})
}

func insertOrgAdmin(ctx context.Context, db pg.Querier, args pgx.NamedArgs) error {
	args["role"] = orgpermission.RoleAdmin
	_, err := db.Exec(ctx, `WITH member AS (
		INSERT INTO memberships (scope, "scopeOrgId", "scopeProjectId", "scopeResourceType", "scopeResourceId", "actorUserId", status)
		VALUES (@scope, @org, @project, @resourceType, @resource, @user, @status) RETURNING id
	) INSERT INTO membership_roles ("membershipId", role) SELECT id, @role FROM member`, args)
	if err != nil {
		return orgLifecycleDBError("create organization administrator membership", err)
	}
	return nil
}

const organizationCertificatePolicies = `[
{"name":"tls-server-certificate","description":"Standard TLS/SSL server certificate for HTTPS services and API endpoints.","subject":[{"type":"common_name","allowed":["*"]}],"sans":[{"type":"dns_name","allowed":["*"]},{"type":"ip_address","allowed":["*"]}],"keyUsages":{"required":["digital_signature"],"allowed":["digital_signature","key_encipherment"]},"extendedKeyUsages":{"required":["server_auth"],"allowed":["server_auth"]},"algorithms":{"signature":["SHA256-ECDSA","SHA384-ECDSA","SHA512-ECDSA","SHA256-RSA","SHA384-RSA","SHA512-RSA"],"keyAlgorithm":["ECDSA-P256","ECDSA-P384","ECDSA-P521","RSA-2048","RSA-3072","RSA-4096"]},"validity":{"max":"365d"}},
{"name":"tls-client-certificate","description":"Client certificate for mutual TLS authentication and API access.","subject":[{"type":"common_name","allowed":["*"]}],"sans":[{"type":"email","allowed":["*"]},{"type":"dns_name","allowed":["*"]}],"keyUsages":{"required":["digital_signature"],"allowed":["digital_signature","key_agreement"]},"extendedKeyUsages":{"required":["client_auth"],"allowed":["client_auth"]},"algorithms":{"signature":["SHA256-ECDSA","SHA384-ECDSA","SHA512-ECDSA"],"keyAlgorithm":["ECDSA-P256","ECDSA-P384","ECDSA-P521"]},"validity":{"max":"365d"}},
{"name":"code-signing-certificate","description":"Certificate for signing software, executables, and packages. Requires hardware security modules.","subject":[{"type":"common_name","allowed":["*"]}],"sans":[{"type":"email","allowed":["*"]}],"keyUsages":{"required":["digital_signature","non_repudiation"],"allowed":["digital_signature","non_repudiation"]},"extendedKeyUsages":{"required":["code_signing"],"allowed":["code_signing","time_stamping"]},"algorithms":{"signature":["SHA256-RSA","SHA384-RSA","SHA512-RSA"],"keyAlgorithm":["RSA-2048","RSA-3072","RSA-4096"]},"validity":{"max":"365d"}},
{"name":"device-certificate","description":"Certificate for IoT devices and embedded systems authentication. IEEE 802.1AR compliant.","subject":[{"type":"common_name","allowed":["*"]}],"sans":[{"type":"dns_name","allowed":["*"]},{"type":"ip_address","allowed":["*"]}],"keyUsages":{"required":["digital_signature"],"allowed":["digital_signature","key_agreement"]},"extendedKeyUsages":{"required":["client_auth"],"allowed":["client_auth","server_auth"]},"algorithms":{"signature":["SHA256-ECDSA","SHA384-ECDSA","SHA512-ECDSA"],"keyAlgorithm":["ECDSA-P256","ECDSA-P384","ECDSA-P521"]},"validity":{"max":"365d"}},
{"name":"user-certificate","description":"Personal certificate for user authentication and email signing. FIPS 201 PIV compliant.","subject":[{"type":"common_name","allowed":["*"]}],"sans":[{"type":"email","allowed":["*"]}],"keyUsages":{"required":["digital_signature"],"allowed":["digital_signature","key_encipherment","key_agreement"]},"extendedKeyUsages":{"required":["client_auth","email_protection"],"allowed":["client_auth","email_protection"]},"algorithms":{"signature":["SHA256-ECDSA","SHA384-ECDSA","SHA512-ECDSA"],"keyAlgorithm":["ECDSA-P256","ECDSA-P384","ECDSA-P521"]},"validity":{"max":"365d"}},
{"name":"email-protection-certificate","description":"S/MIME certificate for email encryption and digital signing. RFC 8550 compliant.","subject":[{"type":"common_name","allowed":["*"]}],"sans":[{"type":"email","allowed":["*"]}],"keyUsages":{"required":["digital_signature"],"allowed":["digital_signature","key_encipherment","key_agreement"]},"extendedKeyUsages":{"required":["email_protection"],"allowed":["email_protection"]},"algorithms":{"signature":["SHA256-RSA","SHA384-RSA","SHA512-RSA"],"keyAlgorithm":["RSA-2048","RSA-3072","RSA-4096"]},"validity":{"max":"365d"}},
{"name":"dual-purpose-server-certificate","description":"Certificate for services requiring both server and client authentication capabilities","subject":[{"type":"common_name","allowed":["*"]}],"sans":[{"type":"dns_name","allowed":["*"]},{"type":"ip_address","allowed":["*"]}],"keyUsages":{"required":["digital_signature"],"allowed":["digital_signature","key_encipherment","key_agreement"]},"extendedKeyUsages":{"required":["server_auth","client_auth"],"allowed":["server_auth","client_auth"]},"algorithms":{"signature":["SHA256-ECDSA","SHA384-ECDSA","SHA512-ECDSA"],"keyAlgorithm":["ECDSA-P256","ECDSA-P384","ECDSA-P521"]},"validity":{"max":"365d"}},
{"name":"intermediate-ca-certificate","description":"Certificate for intermediate Certificate Authorities. Allows signing end-entity certificates and CRLs.","subject":[{"type":"common_name","allowed":["*"]},{"type":"organization","allowed":["*"]}],"sans":[],"keyUsages":{"required":["key_cert_sign","crl_sign"],"allowed":["key_cert_sign","crl_sign","digital_signature"]},"extendedKeyUsages":{"required":[],"allowed":["ocsp_signing"]},"algorithms":{"signature":["SHA256-RSA","SHA384-RSA","SHA512-RSA","SHA256-ECDSA","SHA384-ECDSA","SHA512-ECDSA"],"keyAlgorithm":["RSA-2048","RSA-3072","RSA-4096","ECDSA-P256","ECDSA-P384","ECDSA-P521"]},"validity":{"max":"10y"},"basicConstraints":{"isCA":"required","maxPathLength":0}}
]`

func seedOrganizationCertificatePolicies(ctx context.Context, db pg.Querier, orgID uuid.UUID, projectID string, userID uuid.UUID) error {
	rows, err := db.Query(ctx, `
		INSERT INTO pki_certificate_policies ("projectId", name, description, subject, sans, "keyUsages",
			"extendedKeyUsages", algorithms, validity, "basicConstraints")
		SELECT @project, p.name, p.description, p.subject, p.sans, p."keyUsages", p."extendedKeyUsages",
			p.algorithms, p.validity, p."basicConstraints"
		FROM jsonb_to_recordset(@policies::jsonb) AS p(name text, description text, subject jsonb, sans jsonb,
			"keyUsages" jsonb, "extendedKeyUsages" jsonb, algorithms jsonb, validity jsonb, "basicConstraints" jsonb)
		RETURNING id`, pgx.NamedArgs{"project": projectID, "policies": organizationCertificatePolicies})
	if err != nil {
		return orgLifecycleDBError("seed certificate policies", err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if err != nil {
		return orgLifecycleDBError("seed certificate policies", err)
	}
	for _, id := range ids {
		if err := insertOrgAdmin(ctx, db, pgx.NamedArgs{"scope": "resource", "org": orgID, "project": projectID,
			"resourceType": "certificate-policy", "resource": id.String(), "user": userID}); err != nil {
			return err
		}
	}
	return nil
}

func seedOrganizationPamTemplates(ctx context.Context, db pg.Querier, projectID string) error {
	_, err := db.Exec(ctx, `INSERT INTO pam_account_templates ("projectId", name, type, settings, policies)
		SELECT @project, t, t, jsonb_build_object('recordingEnabled', true, 'recordingStorageBackend', 'postgres',
			'sessionLogMaskingBuiltInDetection', t NOT IN ('windows', 'windows-ad')),
			CASE WHEN t IN ('ssh', 'postgres') THEN '{"output-masking":{"presets":["account-credentials"],"patterns":""}}'::jsonb END
		FROM unnest(ARRAY['ssh','postgres','cockroachdb','mysql','mssql','oracledb','mongodb','redis','kubernetes',
			'aws-iam','gcp-service-account','azure-cli','windows','windows-ad','snowflake','clickhouse']) AS t`,
		pgx.NamedArgs{"project": projectID})
	if err != nil {
		return orgLifecycleDBError("seed PAM templates", err)
	}
	return nil
}

func (a organizationLifecycle) OrganizationCreated(ctx context.Context, orgID uuid.UUID) {
	metering := Resolve[*licenseservice.Metering](a.w, licenseMeteringName)
	metering.SyncSeats(ctx, orgID.String())
	metering.Emit(ctx, orgID.String(), licensemodels.MeterPamIdentities)
}

func (a organizationLifecycle) RecordOrganizationCreated(ctx context.Context, actor *auth.Identity, orgID uuid.UUID, name string) {
	Resolve[*telemetryservice.Service](a.w, telemetryServiceName).Record(ctx, telemetryservice.Event{
		Name: telemetrymodels.EventOrganizationCreated, DistinctID: telemetryservice.DistinctID(actor),
		OrganizationID: orgID.String(), Properties: map[string]any{"name": name},
	})
}

func (p organizationPermission) GetOrgPermission(ctx context.Context, actor *auth.Identity, orgID uuid.UUID, scope orgpermission.ActionScope) (*orgpermission.Permission, error) {
	return Resolve[*orgpermission.Service](p.w, OrgPermissionServiceName).GetOrgPermission(ctx, actor, orgID, scope)
}

// TODO(port): access-control. Replace with its membership service's listOrgMembershipsReaching.
type orgMembershipsReaching struct{ db pg.DB }

func (m orgMembershipsReaching) ListOrgMembershipsReaching(ctx context.Context, actor accesscontrol.Actor) ([]organizationsservice.Membership, error) {
	failed := func(err error) error {
		return errutil.DatabaseErr("Failed to list organization memberships").WithErrf("orgMembershipsReaching(actorId=%s): %w", actor.ID, err)
	}
	rows, err := m.db.Replica().Query(ctx, `
		SELECT m.id, m."scopeOrgId", m."actorGroupId", m.status, m."isActive", m."createdAt",
			COALESCE((SELECT array_agg(r.role ORDER BY r.id) FROM membership_roles r WHERE r."membershipId" = m.id), '{}')
		FROM memberships m
		WHERE m.scope = 'organization'
			AND ((@kind = 'user' AND (m."actorUserId" = @actorId OR m."actorGroupId" IN
				(SELECT g."groupId" FROM user_group_membership g WHERE g."userId" = @actorId)))
			OR (@kind = 'identity' AND (m."actorIdentityId" = @actorId OR m."actorGroupId" IN
				(SELECT g."groupId" FROM identity_group_membership g WHERE g."identityId" = @actorId))))`,
		pgx.NamedArgs{"actorId": actor.ID, "kind": string(actor.Kind)})
	if err != nil {
		return nil, failed(err)
	}
	defer rows.Close()
	memberships := []organizationsservice.Membership{}
	for rows.Next() {
		var id uuid.UUID
		var membership organizationsservice.Membership
		var createdAt time.Time
		if err := rows.Scan(&id, &membership.OrgID, &membership.ViaGroupID, &membership.Status, &membership.IsActive, &createdAt, &membership.Roles); err != nil {
			return nil, failed(err)
		}
		membership.CreatedAt = createdAt
		memberships = append(memberships, membership)
	}
	if err := rows.Err(); err != nil {
		return nil, failed(err)
	}
	return memberships, nil
}

// TODO(port): user-federation. Replace with its SSO method service's findOrgAuthMethods.
type orgSsoMethods struct{ db pg.DB }

func (s orgSsoMethods) FindOrgAuthMethods(ctx context.Context, orgIDs []uuid.UUID) (map[uuid.UUID]string, error) {
	methods := map[uuid.UUID]string{}
	if len(orgIDs) == 0 {
		return methods, nil
	}
	// An organization with more than one active config reports the first of saml, oidc, ldap.
	rows, err := s.db.Replica().Query(ctx, `
		SELECT DISTINCT ON ("orgId") "orgId", method FROM (
			SELECT "orgId", 'saml' AS method, 1 AS precedence FROM saml_configs WHERE "isActive" AND "orgId" = ANY(@orgIds)
			UNION ALL
			SELECT "orgId", 'oidc', 2 FROM oidc_configs WHERE "isActive" AND "orgId" = ANY(@orgIds)
			UNION ALL
			SELECT "orgId", 'ldap', 3 FROM ldap_configs WHERE "isActive" AND "orgId" = ANY(@orgIds)
		) active ORDER BY "orgId", precedence`,
		pgx.NamedArgs{"orgIds": orgIDs})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load SSO methods").WithErrf("orgSsoMethods: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var orgID uuid.UUID
		var method string
		if err := rows.Scan(&orgID, &method); err != nil {
			return nil, errutil.DatabaseErr("Failed to load SSO methods").WithErrf("orgSsoMethods: %w", err)
		}
		methods[orgID] = method
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("Failed to load SSO methods").WithErrf("orgSsoMethods: %w", err)
	}
	return methods, nil
}

// TODO(port): projects. Replace with its projects service's findNewestProjectId.
type orgPamProjects struct{ db pg.DB }

func (p orgPamProjects) FindNewestPamProjectID(ctx context.Context, orgID uuid.UUID) (*string, error) {
	rows, err := p.db.Replica().Query(ctx,
		`SELECT id::text FROM projects WHERE "orgId" = @orgId AND type = 'pam' ORDER BY "createdAt" DESC LIMIT 1`,
		pgx.NamedArgs{"orgId": orgID})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load project").WithErrf("orgPamProjects(orgId=%s): %w", orgID, err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load project").WithErrf("orgPamProjects(orgId=%s): %w", orgID, err)
	}
	if len(ids) == 0 {
		return nil, nil //nolint:nilnil // an organization without a PAM project is not an error
	}
	return &ids[0], nil
}
