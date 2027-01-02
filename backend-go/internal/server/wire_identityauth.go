package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/gocasl"

	eventmodels "github.com/infisical/api/internal/domain/platform/events/models"
	eventsservice "github.com/infisical/api/internal/domain/platform/events/service"
	identityauthclients "github.com/infisical/api/internal/domain/platform/identityauth/clients"
	identityauthhandler "github.com/infisical/api/internal/domain/platform/identityauth/handler"
	identityauthservice "github.com/infisical/api/internal/domain/platform/identityauth/service"
	identityauthstore "github.com/infisical/api/internal/domain/platform/identityauth/store"
	kmsservice "github.com/infisical/api/internal/domain/platform/kmscore/service"
	coremodels "github.com/infisical/api/internal/domain/platform/machineidentity/models"
	mi "github.com/infisical/api/internal/domain/platform/machineidentity/models"
	miservice "github.com/infisical/api/internal/domain/platform/machineidentity/service"
	corestore "github.com/infisical/api/internal/domain/platform/machineidentity/store"
	resourcek8s "github.com/infisical/api/internal/domain/platform/resourceauth/clients/kubernetes"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/reqctx"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const identityAuthProviderTimeout = 10 * time.Second

func init() {
	var handler *identityauthhandler.Handler
	RegisterDomain(Domain{
		Name: "platform/identityauth",
		Build: func(ctx context.Context, w *Wiring) error {
			db := w.Infra.DB
			maxTokenAge := int64(w.Infra.Config.MaxMachineIdentityTokenAgeSeconds)
			buildStores := func(conn pgtx.Conn) identityauthservice.Stores {
				return identityauthservice.Stores{
					AWS:        identityauthstore.NewAWS(conn),
					GCP:        identityauthstore.NewGCP(conn),
					Azure:      identityauthstore.NewAzure(conn),
					AliCloud:   identityauthstore.NewAliCloud(conn),
					OCI:        identityauthstore.NewOCI(conn),
					JWT:        identityauthstore.NewJWT(conn),
					OIDC:       identityauthstore.NewOIDC(conn),
					Kubernetes: identityauthstore.NewKubernetes(conn),
					LDAP:       identityauthstore.NewLDAP(conn),
					TLSCert:    identityauthstore.NewTLSCert(conn),
					SPIFFE:     identityauthstore.NewSPIFFE(conn),
					Tokens:     identityAuthTokens{conn: conn, maxTokenAgeSeconds: maxTokenAge},
				}
			}
			providerHTTP := URLEgressPolicy(w.Infra.Config, false).HTTPClient(identityAuthProviderTimeout)
			jwtKeys := &identityauthclients.JWTKeys{
				HTTP: providerHTTP, Dial: URLEgressPolicy(w.Infra.Config, false).DialContext, Logger: w.Logger,
			}
			svc := identityauthservice.New(ctx, w.Logger, &identityauthservice.Deps{
				Tx:             pgtx.NewRunner(db, buildStores),
				Stores:         buildStores(pgtx.PoolConn(db)),
				Directory:      identityAuthDirectory{db: db},
				Permissions:    identityAuthPermissions{permission: w.Services.Platform.Permission, db: db},
				InstanceAdmins: identityAuthInstanceAdmins{db: db},
				Plan:           identityAuthPlan{w},
				Events:         identityAuthEvents{w},
				TokenCaches:    identityAuthTokenCaches{keyStore: w.Infra.KeyStore},
				Login:          identityAuthLogin{w},
				AWSSTS:         &identityauthclients.AWSSTS{HTTP: providerHTTP},
				GCP:            &identityauthclients.GCP{HTTP: providerHTTP},
				Azure:          &identityauthclients.Azure{HTTP: providerHTTP},
				AliCloudSTS:    &identityauthclients.AliCloudSTS{HTTP: providerHTTP, Logger: w.Logger},
				OCIIdentity:    &identityauthclients.OCIIdentity{HTTP: providerHTTP, Logger: w.Logger},
				JWTKeys:        jwtKeys,
				OIDC:           &identityauthclients.OIDCProvider{Keys: jwtKeys},
				OIDCTemplates:  identityAuthTemplates{},
				Kubernetes: &identityauthclients.KubernetesAPI{
					Transport: resourcek8s.New(w.Logger, URLEgressPolicy(w.Infra.Config, false)), Logger: w.Logger,
				},
				KubernetesGateways:  identityAuthGateways{},
				KubernetesTemplates: identityAuthKubernetesTemplates{},
				LDAP: &identityauthclients.LDAPDirectory{
					Egress: HostEgressPolicy(w.Infra.Config, false), Logger: w.Logger, SelfHosted: !w.Infra.Config.IsCloud,
				},
				LDAPTemplates: identityAuthLDAPTemplates{},
				Lockouts:      &identityauthclients.Lockouts{Keys: w.Infra.KeyStore, Logger: w.Logger},
				SPIFFEBundles: &identityauthclients.SPIFFEBundles{
					HTTP: providerHTTP, Dial: URLEgressPolicy(w.Infra.Config, false).DialContext,
				},
				SPIFFEKeyMisses: &identityauthclients.SPIFFEKeyMisses{Keys: w.Infra.KeyStore, Logger: w.Logger},
				OrgCipher:       identityAuthOrgCipher{w},
			})
			Provide(w, "platform/identityauth", svc)
			handler = identityauthhandler.New(&identityauthhandler.Deps{
				Service:      svc,
				Recorder:     w.Services.Platform.AuditLog,
				LoginAuditor: identityAuthLoginAuditor{audit: w.Services.Platform.AuditLog},
				Telemetry:    identityAuthTelemetry{w},
				LoginLimiter: identityAuthLoginLimiter{w},
				ClientCertificateHeaders: identityauthhandler.ClientCertificateHeaders{
					Leaf:  w.Infra.Config.IdentityTLSCertAuthClientCertificateHeaderKey,
					Chain: w.Infra.Config.IdentityTLSCertAuthClientCertificateChainHeaderKey,
				},
			})
			return nil
		},
		Mount: func(w *Wiring) { w.Router.Route("/api/v1/auth", handler.Register) },
	})
}

// identityAuthLogin hands a login to the pipeline machine-identities-core owns (identity checks,
// organization scope, token issuance).
type identityAuthLogin struct{ w *Wiring }

// identityAuthTemplates refuses auth template links until the enterprise auth templates are ported.
// TODO(port): machine-identities EE auth templates (backend/src/domains/platform/machine-identities/ee).
type identityAuthTemplates struct{}

func (identityAuthTemplates) ResolveForLink(context.Context, *auth.Identity, string, uuid.UUID) (*identityauthservice.OIDCTemplateFields, error) {
	return nil, errutil.NotImplemented("Machine identity auth templates are not available on this server yet")
}

func (identityAuthTemplates) FindName(context.Context, string, uuid.UUID) (string, error) {
	return "", nil
}

// identityAuthOrgCipher opens an organization's data key through KMS Core.
type identityAuthOrgCipher struct{ w *Wiring }

func (c identityAuthOrgCipher) OrganizationCipher(ctx context.Context, orgID string) (identityauthservice.Cipher, error) {
	id, err := uuid.Parse(orgID)
	if err != nil {
		return nil, errutil.BadRequest("Invalid organization ID")
	}
	return Resolve[*kmsservice.DataKeys](c.w, KmsCoreDataKeys).OrganizationCipher(ctx, id)
}

func (l identityAuthLogin) Login(ctx context.Context, in *identityauthservice.LoginInput) (*identityauthservice.IssuedLogin, error) {
	var organizationSlug string
	if in.OrganizationSlug != nil {
		organizationSlug = *in.OrganizationSlug
	}
	issued, identity, err := Resolve[*MachineIdentity](l.w, "platform/machineidentity").Login.Login(ctx, miservice.LoginInput{
		IdentityID: in.IdentityID, AuthMethod: in.AuthMethod, OrganizationSlug: organizationSlug, Policy: in.Policy,
		Verify: func(ctx context.Context, identity *mi.Identity, _ *miservice.Org) (*miservice.VerifiedLogin, error) {
			verified, err := in.Verify(ctx, identity)
			if err != nil {
				return nil, err
			}
			return &miservice.VerifiedLogin{IdentityAuth: verified.IdentityAuth, Cnf: verified.Confirmation}, nil
		},
	})
	if err != nil {
		return nil, err
	}
	return &identityauthservice.IssuedLogin{AccessToken: issued.AccessToken, TokenID: issued.Token.ID(), TokenTTL: issued.TTL, Identity: identity}, nil
}

// identityAuthLoginLimiter applies the per-organization login limit machine-identities-core builds.
type identityAuthLoginLimiter struct{ w *Wiring }

func (l identityAuthLoginLimiter) Check(rw http.ResponseWriter, r *http.Request, identityID string) error {
	return Resolve[*MachineIdentity](l.w, "platform/machineidentity").LoginRateLimit.Check(rw, r, identityID)
}

// identityAuthDirectory reads an identity, whether it holds a role in the organization, and which
// auth methods it has.
// TODO(port): machine-identities-core - replace with its identity directory.
type identityAuthDirectory struct{ db pg.DB }

var identityAuthMethodTables = []struct {
	method auth.IdentityAuthMethod
	table  string
}{
	{auth.IdentityAuthMethodUniversal, "identity_universal_auths"},
	{auth.IdentityAuthMethodToken, "identity_token_auths"},
	{auth.IdentityAuthMethodKubernetes, "identity_kubernetes_auths"},
	{auth.IdentityAuthMethodGCP, "identity_gcp_auths"},
	{auth.IdentityAuthMethodAliCloud, "identity_alicloud_auths"},
	{auth.IdentityAuthMethodAWS, "identity_aws_auths"},
	{auth.IdentityAuthMethodAzure, "identity_azure_auths"},
	{auth.IdentityAuthMethodTLSCert, "identity_tls_cert_auths"},
	{auth.IdentityAuthMethodOCI, "identity_oci_auths"},
	{auth.IdentityAuthMethodOIDC, "identity_oidc_auths"},
	{auth.IdentityAuthMethodJWT, "identity_jwt_auths"},
	{auth.IdentityAuthMethodLDAP, "identity_ldap_auths"},
	{auth.IdentityAuthMethodSPIFFE, "identity_spiffe_auths"},
}

func (d identityAuthDirectory) FindIdentityOrg(ctx context.Context, identityID string) (string, bool, error) {
	id, err := uuid.Parse(identityID)
	if err != nil {
		return "", false, nil //nolint:nilerr // the failure is the answer, not an error
	}
	var orgID string
	err = d.db.Replica().QueryRow(ctx, `SELECT "orgId" FROM identities WHERE id = @id`, pgx.NamedArgs{"id": id}).Scan(&orgID)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, errutil.DatabaseErr("Failed to find identity").WithErrf("identityAuthDirectory.FindIdentityOrg(identityId=%s): %w", identityID, err)
	}
	return orgID, true, nil
}

func (d identityAuthDirectory) FindOrgMemberIdentity(ctx context.Context, identityID string, orgID string) (*identityauthservice.ManagedIdentity, error) {
	id, err := uuid.Parse(identityID)
	if err != nil {
		return nil, nil //nolint:nilnil,nilerr // an id that is not a UUID names no identity
	}
	dbErr := func(err error) error {
		return errutil.DatabaseErr("Failed to find identity").WithErrf("identityAuthDirectory.FindOrgMemberIdentity(identityId=%s): %w", identityID, err)
	}
	query := `SELECT i.id, i.name, i."orgId", i."projectId", i."hasDeleteProtection", i."isDisabled", i."createdAt", i."updatedAt",
		EXISTS (
			SELECT 1 FROM memberships m JOIN membership_roles r ON r."membershipId" = m.id
			WHERE m.scope = 'organization' AND m."actorIdentityId" = i.id AND m."scopeOrgId" = @orgId
		)`
	for _, t := range identityAuthMethodTables {
		query += `, EXISTS (SELECT 1 FROM ` + t.table + ` a WHERE a."identityId" = i.id)`
	}
	query += ` FROM identities i WHERE i.id = @id`

	var rec mi.IdentityRecord
	var holdsRole bool
	attached := make([]bool, len(identityAuthMethodTables))
	dest := []any{&rec.ID, &rec.Name, &rec.OrgID, &rec.ProjectID, &rec.HasDeleteProtection, &rec.IsDisabled, &rec.CreatedAt, &rec.UpdatedAt, &holdsRole}
	for i := range attached {
		dest = append(dest, &attached[i])
	}
	err = d.db.Replica().QueryRow(ctx, query, pgx.NamedArgs{"id": id, "orgId": orgID}).Scan(dest...)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent identity is not an error
	}
	if err != nil {
		return nil, dbErr(err)
	}
	if !holdsRole {
		return nil, nil //nolint:nilnil // an identity with no role in the organization is not found through it
	}
	found := &identityauthservice.ManagedIdentity{Identity: mi.RestoreIdentity(rec), OrgID: orgID}
	for i, t := range identityAuthMethodTables {
		if attached[i] {
			found.AuthMethods = append(found.AuthMethods, t.method)
		}
	}
	return found, nil
}

// identityAuthPermissions checks the Identity subject at the organization, or at the project for
// a project identity, and on the legacy privilege system that the actor out-ranks the identity.
type identityAuthPermissions struct {
	permission *permission.Service
	db         pg.DB
}

const orgIdentitySubject = "identity"

func (p identityAuthPermissions) AssertAccess(ctx context.Context, actor *auth.Identity, check identityauthservice.AuthAccessCheck) error {
	_, err := p.assertAction(ctx, actor, check)
	return err
}

// assertAction checks the action and returns how to bound the change on the legacy privilege system.
func (p identityAuthPermissions) assertAction(ctx context.Context, actor *auth.Identity, check identityauthservice.AuthAccessCheck) (legacyBoundary func() error, err error) {
	action := string(check.Action)
	if projectID := check.Identity.ProjectID(); projectID != nil {
		result, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
			Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: *projectID,
			ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
			ActionProjectType: permission.ActionProjectTypeAny,
		})
		if err != nil {
			return nil, err
		}
		subject := project.IdentitySubject{IdentityID: check.Identity.ID()}
		if !gocasl.Can(result.Permission.Ability, gocasl.DefineAction[project.IdentitySubject](action), subject) {
			return nil, errutil.PermissionDenied(action, project.SubIdentity, []any{})
		}
		return func() error {
			identityID, err := uuid.Parse(check.Identity.ID())
			if err != nil {
				return errutil.BadRequest("Invalid identity ID")
			}
			// TODO(port): access-control - the identity's additional privileges and folder grants are
			// not part of the held permissions yet.
			held, err := p.permission.HeldProjectRolePermissions(ctx, auth.ActorTypeIdentity, identityID, actor.OrgID, *projectID)
			if err != nil {
				return err
			}
			return casl.NewActorPermission(result.Permission.Rules, false).AssertOutranks(casl.BoundsCheck{
				Actions: []string{action}, Subject: project.SubIdentity,
				Fields: map[string]any{"identityId": check.Identity.ID()}, Message: check.BoundaryMessage,
			}, held)
		}, nil
	}
	grants, member, err := p.permission.ListOrgGrants(ctx, actor.Actor, actor.ActorID, actor.OrgID)
	if err != nil {
		return nil, err
	}
	if !member {
		return nil, errutil.Forbidden("You are not a member of this organization with ID %s. Please assign this %s to the organization with the appropriate permissions, then try again.", check.OrgID, actor.Actor)
	}
	if !canOnOrgIdentity(grants, action) {
		return nil, errutil.PermissionDenied(action, orgIdentitySubject, []any{})
	}
	return func() error {
		for _, grant := range grants {
			if grant.Role == orgRoleAdmin {
				return nil
			}
		}
		// TODO(port): permission-engine - comparing a custom org role with the identity's org roles
		// needs org CASL abilities, which the engine does not build yet.
		return errutil.NotImplemented("Managing identity auth on an organization that uses the legacy privilege system is not available on this server yet for this role")
	}, nil
}

func (p identityAuthPermissions) AssertManage(ctx context.Context, actor *auth.Identity, check identityauthservice.AuthAccessCheck) error {
	legacyBoundary, err := p.assertAction(ctx, actor, check)
	if err != nil {
		return err
	}
	var usesNewPrivilegeSystem bool
	err = p.db.Replica().QueryRow(ctx, `SELECT "shouldUseNewPrivilegeSystem" FROM organizations WHERE id = @orgId`,
		pgx.NamedArgs{"orgId": actor.OrgID}).Scan(&usesNewPrivilegeSystem)
	if err != nil {
		return errutil.DatabaseErr("Failed to load organization").WithErrf("identityAuthPermissions.AssertManage(orgId=%s): %w", actor.OrgID, err)
	}
	if usesNewPrivilegeSystem {
		return nil
	}
	return legacyBoundary()
}

// canOnOrgIdentity evaluates the organization Identity subject over everything the actor holds.
// The built-in admin holds every identity action; the built-in member reads, creates, edits and
// deletes identities but does not manage their auth.
func canOnOrgIdentity(grants []permission.OrgGrant, action string) bool {
	allowed := false
	for _, grant := range grants {
		switch {
		case grant.Role == orgRoleAdmin:
			allowed = true
		case grant.Role == orgRoleMember:
			switch action {
			case "read", "create", "edit", "delete":
				allowed = true
			}
		case grant.Permissions != nil:
			var packed []gocasl.PackedRule
			if err := json.Unmarshal([]byte(*grant.Permissions), &packed); err != nil {
				continue
			}
			for _, rule := range gocasl.UnpackRules(packed) {
				if ruleCovers(rule.Subject, orgIdentitySubject, "all") && ruleCovers(rule.Action, action, "manage") {
					allowed = !rule.Inverted
				}
			}
		}
	}
	return allowed
}

// TODO(port): super-admin - read through the server config service once it is shared.
type identityAuthInstanceAdmins struct{ db pg.DB }

func (a identityAuthInstanceAdmins) IsInstanceAdminIdentity(ctx context.Context, identityID string) (bool, error) {
	var isAdmin bool
	err := a.db.Replica().QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM super_admin WHERE @identityId = ANY("adminIdentityIds"))`,
		pgx.NamedArgs{"identityId": identityID}).Scan(&isAdmin)
	if err != nil {
		return false, errutil.DatabaseErr("Failed to load server config").WithErrf("identityAuthInstanceAdmins.IsInstanceAdminIdentity: %w", err)
	}
	return isAdmin, nil
}

// identityAuthEvents resolves the outbox at request time: Build order is undefined.
type identityAuthEvents struct{ w *Wiring }

func (e identityAuthEvents) EmitIn(ctx context.Context, tx *pgtx.Tx, events []eventmodels.Input) error {
	return Resolve[*eventsservice.Service](e.w, ProvidedEvents).EmitIn(ctx, tx, events)
}

type identityAuthPlan struct{ w *Wiring }

func (p identityAuthPlan) AllowsLDAP(ctx context.Context, orgID string) (bool, error) {
	plan, err := p.w.Infra.License.GetPlan(ctx, orgID)
	if err != nil {
		return false, err
	}
	return plan.LDAP, nil
}

func (p identityAuthPlan) AllowsIPAllowlisting(ctx context.Context, orgID string) (bool, error) {
	plan, err := p.w.Infra.License.GetPlan(ctx, orgID)
	if err != nil {
		return false, err
	}
	return plan.IPAllowlisting, nil
}

// identityAuthTokens removes what an auth method issued, through the core's token stores.
type identityAuthTokens struct {
	conn               pgtx.Conn
	maxTokenAgeSeconds int64
}

func (t identityAuthTokens) DeleteForAuthMethod(ctx context.Context, identityID string, method auth.IdentityAuthMethod) error {
	_, err := corestore.NewAccessTokenPostgres(t.conn).DeleteForAuthMethod(ctx, identityID, method)
	return err
}

func (t identityAuthTokens) InsertAuthMethodRevocation(ctx context.Context, identityID string, method auth.IdentityAuthMethod) error {
	marker := coremodels.NewScopedRevocation(identityID, string(method), t.maxTokenAgeSeconds, time.Now())
	return corestore.NewRevocationPostgres(t.conn).Insert(ctx, marker)
}

// identityAuthTokenCaches touches the keys the access token validation reads. The key names and
// TTLs are frozen: pods of the TS backend read the same keys.
type identityAuthTokenCaches struct{ keyStore keystore.KeyStore }

const identityRevocationVersionTTL = 7 * 24 * time.Hour

// The version is seeded with the current time so a counter that expired and restarts never
// repeats a value a cached verdict was stamped with.
func (c identityAuthTokenCaches) BumpRevocationVersion(ctx context.Context, identityID string) error {
	key := keystore.PrefixIdentityRevocationVersion(identityID)
	seeded, err := c.keyStore.SetItemWithExpiryNX(ctx, key, identityRevocationVersionTTL, strconv.FormatInt(time.Now().UnixMilli(), 10))
	if err != nil {
		return errutil.InternalServer("Failed to revoke identity tokens").WithErrf("identityAuthTokenCaches.BumpRevocationVersion: %w", err)
	}
	if seeded {
		return nil
	}
	if _, err := c.keyStore.IncrementBy(ctx, key, 1); err != nil {
		return errutil.InternalServer("Failed to revoke identity tokens").WithErrf("identityAuthTokenCaches.BumpRevocationVersion: %w", err)
	}
	if _, err := c.keyStore.SetExpiry(ctx, key, identityRevocationVersionTTL); err != nil {
		return errutil.InternalServer("Failed to revoke identity tokens").WithErrf("identityAuthTokenCaches.BumpRevocationVersion: %w", err)
	}
	return nil
}

// A failed invalidation is not an error: the cached list expires by itself within five minutes.
func (c identityAuthTokenCaches) InvalidateTrustedIPs(ctx context.Context, identityID string, method auth.IdentityAuthMethod) error {
	_, _ = c.keyStore.DeleteItem(ctx, keystore.PrefixIdentityTrustedIps(identityID, string(method))) //nolint:errcheck // a stale cache entry expires by itself
	return nil
}

type identityAuthLoginAuditor struct{ audit *auditlog.Service }

func (a identityAuthLoginAuditor) RecordLogin(ctx context.Context, identity identityauthhandler.LoginIdentity, event auditlog.Event) {
	client := reqctx.ClientFrom(ctx)
	_ = a.audit.RecordResolved(ctx, &auditlog.ResolvedInput{ //nolint:errcheck // a lost audit entry must not fail the request
		OrgID: identity.OrgID, Event: event,
		Actor: auditlog.Actor{
			Type:     auditlog.ActorTypeIdentity,
			Metadata: auditlog.IdentityActorMetadata{Name: identity.Name, IdentityID: identity.IdentityID},
		},
		IPAddress: client.IP, UserAgent: client.UserAgent, UserAgentType: auditlog.GetUserAgentType(client.UserAgent),
	})
}

type identityAuthTelemetry struct{ w *Wiring }

func (t identityAuthTelemetry) Record(ctx context.Context, event, organizationID string, properties map[string]any) {
	billingTelemetry(t).Record(ctx, event, organizationID, properties)
}

// TODO(port): machine-identities-core - the login telemetry (debounced "Machine Identity Login"
// event) is owned by the core login pipeline.
func (identityAuthTelemetry) RecordLogin(context.Context, string, string, auth.IdentityAuthMethod) {}

const identityAuthGatewayUnavailable = "Routing Kubernetes auth through a gateway is not available on this server yet"

// identityAuthGateways refuses gateway-routed Kubernetes auth until the gateway domain is ported.
// TODO(port): gateway
type identityAuthGateways struct{}

func (identityAuthGateways) AssertGatewayAttachable(context.Context, *auth.Identity, uuid.UUID, identityauthservice.KubernetesGatewayAttach) error {
	return errutil.NotImplemented(identityAuthGatewayUnavailable)
}

func (identityAuthGateways) AssertPoolAttachable(context.Context, *auth.Identity, uuid.UUID, identityauthservice.KubernetesGatewayAttach) error {
	return errutil.NotImplemented(identityAuthGatewayUnavailable)
}

func (identityAuthGateways) PickHealthyGateway(context.Context, uuid.UUID) (uuid.UUID, error) {
	return uuid.Nil, errutil.NotImplemented(identityAuthGatewayUnavailable)
}

func (identityAuthGateways) Target(identityauthservice.KubernetesGatewayRoute) resourcek8s.Target {
	return resourcek8s.Target{
		Name: "gateway",
		Executor: func(context.Context, string, string, any, map[string]string) (*resourcek8s.Response, error) {
			return nil, errutil.NotImplemented(identityAuthGatewayUnavailable)
		},
	}
}

// identityAuthKubernetesTemplates refuses Kubernetes auth template links until the enterprise
// auth templates are ported.
// TODO(port): machine-identities auth templates (EE)
type identityAuthKubernetesTemplates struct{}

func (identityAuthKubernetesTemplates) ResolveForLink(context.Context, *auth.Identity, string, uuid.UUID) (*identityauthservice.KubernetesTemplate, error) {
	return nil, errutil.NotImplemented("Machine identity auth templates are not available on this server yet")
}

func (identityAuthKubernetesTemplates) AssertDirectHostAllowed(context.Context, string) error {
	return errutil.NotImplemented("Machine identity auth templates are not available on this server yet")
}

// identityAuthLDAPTemplates refuses LDAP auth template links until the enterprise auth template
// service is ported.
// TODO(port): machine-identities auth templates (EE)
type identityAuthLDAPTemplates struct{}

func (identityAuthLDAPTemplates) ResolveForLink(context.Context, *auth.Identity, identityauthservice.LDAPTemplateLink) (*identityauthservice.LDAPTemplate, error) {
	return nil, errutil.NotImplemented("Machine identity auth templates are not available on this server yet")
}
