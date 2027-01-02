package server

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/netip"
	"net/url"
	"slices"
	"strconv"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/gocasl"

	identityauthservice "github.com/infisical/api/internal/domain/platform/identityauth/service"
	templatehandler "github.com/infisical/api/internal/domain/platform/identityauthtemplate/handler"
	templatemodels "github.com/infisical/api/internal/domain/platform/identityauthtemplate/models"
	templateservice "github.com/infisical/api/internal/domain/platform/identityauthtemplate/service"
	templatestore "github.com/infisical/api/internal/domain/platform/identityauthtemplate/store"
	kmsservice "github.com/infisical/api/internal/domain/platform/kmscore/service"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	mi "github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/egress"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const identityAuthTemplateServiceName = "platform/identityauthtemplate"

func init() {
	var handler *templatehandler.Handler
	RegisterDomain(Domain{
		Name: identityAuthTemplateServiceName,
		Build: func(ctx context.Context, w *Wiring) error {
			db := w.Infra.DB
			buildStores := func(conn pgtx.Conn) templateservice.Stores {
				return templateservice.Stores{Templates: templatestore.NewPostgres(conn), Links: templatestore.NewPostgresLinks(conn)}
			}
			svc := templateservice.New(ctx, w.Logger, &templateservice.Deps{
				Tx:             pgtx.NewRunner(db, buildStores),
				Stores:         buildStores(pgtx.PoolConn(db)),
				Plans:          identityAuthTemplatePlans{w},
				Cap:            identityAuthTemplateCap{w},
				Permissions:    identityAuthTemplatePermissions{permission: w.Services.Platform.Permission},
				IdentityAccess: identityAuthTemplateIdentityAccess{permissions: identityAuthPermissions{permission: w.Services.Platform.Permission, db: db}},
				InstanceAdmins: identityAuthTemplateInstanceAdmins{db: db},
				Orgs:           identityAuthTemplateOrgs{db: db},
				Cipher:         identityAuthTemplateCipher{w},
				URLGuard: identityAuthTemplateURLGuard{
					policy: URLEgressPolicy(w.Infra.Config, false), skip: w.Infra.Config.IsDevelopmentMode,
				},
				Gateways: identityAuthTemplateGateways{},
			})
			Provide(w, identityAuthTemplateServiceName, svc)
			handler = templatehandler.New(&templatehandler.Deps{Service: svc, Recorder: w.Services.Platform.AuditLog})
			return nil
		},
		Mount: func(w *Wiring) { w.Router.Route("/api/v1/identity-templates", handler.Register) },
	})
}

type identityAuthTemplatePlans struct{ w *Wiring }

func (p identityAuthTemplatePlans) Plan(ctx context.Context, orgID string) (templateservice.Plan, error) {
	plan := Resolve[*licenseservice.Service](p.w, licenseServiceName).GetPlan(ctx, orgID)
	return templateservice.Plan{
		AuthTemplates: plan.Has(licensemodels.FeatureMachineIdentityAuthTemplates),
		Gateway:       plan.Has(licensemodels.FeatureGateway),
		GatewayPool:   plan.Has(licensemodels.FeatureGatewayPool),
	}, nil
}

type identityAuthTemplateCap struct{ w *Wiring }

func (c identityAuthTemplateCap) limits(ctx context.Context, orgID string) licensemodels.ResourceLimits {
	return Resolve[*licenseservice.Service](c.w, licenseServiceName).GetResourceLimits(ctx, orgID)
}

func (c identityAuthTemplateCap) IsCapped(ctx context.Context, orgID string) bool {
	return c.limits(ctx, orgID).Max(licensemodels.ResourceIdentityAuthTemplatesPerOrg) != nil
}

func (c identityAuthTemplateCap) AssertWithin(ctx context.Context, orgID string, used int) error {
	return c.limits(ctx, orgID).AssertWithin(licensemodels.ResourceIdentityAuthTemplatesPerOrg, used, 1, func(limitMax int) string {
		return "Your organization and its sub-organizations already have the maximum of " + strconv.Itoa(limitMax) +
			" machine identity auth templates. Delete templates you no longer use before creating another."
	})
}

const (
	orgSubjectAuthTemplate = "machine-identity-auth-template"
	orgSubjectGateway      = "gateway"
	orgSubjectGatewayPool  = "gateway-pool"
)

// memberOrgActions is what the built-in member role holds on each subject (org-permission-set.ts).
var memberOrgActions = map[string][]string{
	orgSubjectAuthTemplate: {string(templateservice.ActionList), string(templateservice.ActionUnlink), string(templateservice.ActionAttach)},
	orgSubjectGateway:      {"list-gateways", "create-gateways", "attach-gateways"},
	orgSubjectGatewayPool:  {"list-gateway-pools", "attach-gateway-pools"},
}

// TODO(port): permission-engine - evaluates the org subject over the actor's grants until org
// permissions are shared as a service.
type identityAuthTemplatePermissions struct{ permission *permission.Service }

func (p identityAuthTemplatePermissions) assert(ctx context.Context, actor *auth.Identity, orgID, subject, action string) error {
	grants, err := billingPermissions{permission: p.permission}.grants(ctx, actor, orgID)
	if err != nil {
		return err
	}
	allowed := false
	for _, grant := range grants {
		switch {
		case grant.Role == orgRoleAdmin:
			allowed = true
		case grant.Role == orgRoleMember:
			if slices.Contains(memberOrgActions[subject], action) {
				allowed = true
			}
		case grant.Permissions != nil:
			var packed []gocasl.PackedRule
			if err := json.Unmarshal([]byte(*grant.Permissions), &packed); err != nil {
				continue
			}
			for _, rule := range gocasl.UnpackRules(packed) {
				if ruleCovers(rule.Subject, subject, "all") && ruleCovers(rule.Action, action, "manage") {
					allowed = !rule.Inverted
				}
			}
		}
	}
	if !allowed {
		return errutil.PermissionDenied(action, subject, []any{})
	}
	return nil
}

func (p identityAuthTemplatePermissions) AssertTemplateAction(ctx context.Context, actor *auth.Identity, orgID string, action templateservice.Action) error {
	return p.assert(ctx, actor, orgID, orgSubjectAuthTemplate, string(action))
}

func (p identityAuthTemplatePermissions) AssertAttachGateway(ctx context.Context, actor *auth.Identity, orgID string) error {
	return p.assert(ctx, actor, orgID, orgSubjectGateway, "attach-gateways")
}

func (p identityAuthTemplatePermissions) AssertAttachGatewayPool(ctx context.Context, actor *auth.Identity, orgID string) error {
	return p.assert(ctx, actor, orgID, orgSubjectGatewayPool, "attach-gateway-pools")
}

type identityAuthTemplateIdentityAccess struct{ permissions identityAuthPermissions }

func (a identityAuthTemplateIdentityAccess) AssertEditAuth(ctx context.Context, actor *auth.Identity, orgID string, usage templatestore.Usage, boundaryMessage string) error {
	identity := mi.RestoreIdentity(mi.IdentityRecord{ID: usage.IdentityID, Name: usage.IdentityName, OrgID: orgID, ProjectID: usage.IdentityProjectID})
	return a.permissions.AssertManage(ctx, actor, identityauthservice.AuthAccessCheck{
		Identity: identity, OrgID: orgID, Action: identityauthservice.ActionEditAuth, BoundaryMessage: boundaryMessage,
	})
}

// TODO(port): super-admin - read through the server config service once it is shared.
type identityAuthTemplateInstanceAdmins struct{ db pg.DB }

func (a identityAuthTemplateInstanceAdmins) AdminIdentityIDs(ctx context.Context) ([]string, error) {
	var ids []string
	err := a.db.Replica().QueryRow(ctx, `SELECT COALESCE("adminIdentityIds", '{}')::text[] FROM super_admin LIMIT 1`).Scan(&ids)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load server config").WithErrf("identityAuthTemplateInstanceAdmins.AdminIdentityIDs: %w", err)
	}
	return ids, nil
}

// TODO(port): organizations - read the root org through its service once it is shared.
type identityAuthTemplateOrgs struct{ db pg.DB }

func (o identityAuthTemplateOrgs) RootOrgID(ctx context.Context, orgID string) (string, error) {
	var rootOrgID string
	err := o.db.Replica().QueryRow(ctx, `SELECT COALESCE("rootOrgId", id)::text FROM organizations WHERE id = @orgId`,
		pgx.NamedArgs{"orgId": orgID}).Scan(&rootOrgID)
	if err != nil {
		return "", errutil.DatabaseErr("Failed to load organization").WithErrf("identityAuthTemplateOrgs.RootOrgID(orgId=%s): %w", orgID, err)
	}
	return rootOrgID, nil
}

type identityAuthTemplateCipher struct{ w *Wiring }

func (c identityAuthTemplateCipher) OrganizationCipher(ctx context.Context, orgID string) (templateservice.Cipher, error) {
	id, err := uuid.Parse(orgID)
	if err != nil {
		return nil, errutil.BadRequest("Invalid organization ID")
	}
	return Resolve[*kmsservice.DataKeys](c.w, KmsCoreDataKeys).OrganizationCipher(ctx, id)
}

// identityAuthTemplateURLGuard ports the template URL guard (validateAndPinUrl): a template's
// URL is checked when it is saved, as TS does, and every later connection dials through egress.
type identityAuthTemplateURLGuard struct {
	policy egress.Policy
	skip   bool
}

type templateURLLookupError struct{ message string }

func (e *templateURLLookupError) Error() string { return e.message }

func (g identityAuthTemplateURLGuard) check(ctx context.Context, rawURL string) error {
	if g.skip {
		return nil
	}
	parsed, err := url.Parse(rawURL)
	if err != nil || parsed.Host == "" {
		return &templateURLLookupError{message: "Invalid URL"}
	}
	if parsed.User != nil {
		return errutil.BadRequest("URLs with user credentials (e.g., user:pass@) are not allowed")
	}
	host := strings.TrimSuffix(strings.TrimSuffix(strings.TrimPrefix(parsed.Hostname(), "["), "]"), ".")
	var addrs []netip.Addr
	if addr, err := netip.ParseAddr(host); err == nil {
		addrs = []netip.Addr{addr}
	} else {
		if !g.policy.AllowInternal && (host == "localhost" || host == "host.docker.internal") {
			return errutil.BadRequest(egress.URLRefusedMessage)
		}
		if addrs, err = net.DefaultResolver.LookupNetIP(ctx, "ip", host); err != nil || len(addrs) == 0 {
			return &templateURLLookupError{message: "Could not resolve hostname to any IP address"}
		}
	}
	if !g.policy.AllowInternal && slices.ContainsFunc(addrs, egress.IsInternal) {
		return errutil.BadRequest(egress.URLRefusedMessage)
	}
	return nil
}

func (g identityAuthTemplateURLGuard) AssertAllowed(ctx context.Context, rawURL string) error {
	err := g.check(ctx, rawURL)
	var lookup *templateURLLookupError
	if errors.As(err, &lookup) {
		return errutil.BadRequest("%s", lookup.message)
	}
	return err
}

func (g identityAuthTemplateURLGuard) AssertResolvable(ctx context.Context, rawURL, fieldLabel string) error {
	err := g.check(ctx, rawURL)
	var lookup *templateURLLookupError
	if errors.As(err, &lookup) {
		return errutil.BadRequest("Could not resolve the host of the %s '%s'. Check the URL and that the host resolves from Infisical.", fieldLabel, urlForLog(rawURL))
	}
	return err
}

// urlForLog drops credentials, query and fragment (sanitizeUrlForLog).
func urlForLog(rawURL string) string {
	parsed, err := url.Parse(rawURL)
	if err != nil {
		return "[invalid-url]"
	}
	parsed.User, parsed.RawQuery, parsed.Fragment = nil, "", ""
	return parsed.String()
}

const identityAuthTemplateGatewayUnavailable = "Attaching a gateway or gateway pool to an auth template is not available on this server yet"

// TODO(port): gateway - the individual-gateway rule and the gateway and pool lookups are the gateway
// domain's.
type identityAuthTemplateGateways struct{}

func (identityAuthTemplateGateways) AssertIndividualGatewayAllowed(context.Context, string, *string, *string) error {
	return errutil.NotImplemented(identityAuthTemplateGatewayUnavailable)
}

func (identityAuthTemplateGateways) GatewayExists(context.Context, string, string) (bool, error) {
	return false, errutil.NotImplemented(identityAuthTemplateGatewayUnavailable)
}

func (identityAuthTemplateGateways) PoolExists(context.Context, string, string) (bool, error) {
	return false, errutil.NotImplemented(identityAuthTemplateGatewayUnavailable)
}

// The identity auth services link templates through these, resolved per request: Build order is
// undefined.

func resolveTemplate(ctx context.Context, w *Wiring, actor *auth.Identity, in templateservice.LinkInput) (*templateservice.Linked, error) {
	return Resolve[*templateservice.Service](w, identityAuthTemplateServiceName).ResolveForLink(ctx, actor, in)
}

func templateString(fields map[string]any, key string) string {
	if s, ok := fields[key].(string); ok {
		return s
	}
	return ""
}

func templateUUID(id *string) *uuid.UUID {
	if id == nil {
		return nil
	}
	parsed, err := uuid.Parse(*id)
	if err != nil {
		return nil
	}
	return &parsed
}

type identityAuthTemplates struct{ w *Wiring }

func (t identityAuthTemplates) ResolveForLink(ctx context.Context, actor *auth.Identity, orgID string, templateID uuid.UUID) (*identityauthservice.OIDCTemplateFields, error) {
	linked, err := resolveTemplate(ctx, t.w, actor, templateservice.LinkInput{
		OrgID: orgID, TemplateID: templateID.String(), Method: templatemodels.MethodOIDC, NotFoundLabel: "OIDC",
	})
	if err != nil {
		return nil, err
	}
	return &identityauthservice.OIDCTemplateFields{
		ID: templateID, Name: linked.Name, DiscoveryURL: templateString(linked.Fields, "oidcDiscoveryUrl"),
		BoundIssuer: templateString(linked.Fields, "boundIssuer"), BoundAudiences: templateString(linked.Fields, "boundAudiences"),
		CACert: templateString(linked.Fields, "caCert"),
	}, nil
}

func (t identityAuthTemplates) FindName(ctx context.Context, orgID string, templateID uuid.UUID) (string, error) {
	return Resolve[*templateservice.Service](t.w, identityAuthTemplateServiceName).FindName(ctx, orgID, templateID.String())
}

type identityAuthKubernetesTemplates struct{ w *Wiring }

func (t identityAuthKubernetesTemplates) ResolveForLink(ctx context.Context, actor *auth.Identity, orgID string, templateID uuid.UUID) (*identityauthservice.KubernetesTemplate, error) {
	linked, err := resolveTemplate(ctx, t.w, actor, templateservice.LinkInput{
		OrgID: orgID, TemplateID: templateID.String(), Method: templatemodels.MethodKubernetes, NotFoundLabel: "Kubernetes",
	})
	if err != nil {
		return nil, err
	}
	template := &identityauthservice.KubernetesTemplate{
		ID: templateID, Name: linked.Name, TokenReviewMode: templateString(linked.Fields, "tokenReviewMode"),
		KubernetesHost: templateString(linked.Fields, "kubernetesHost"), CACert: templateString(linked.Fields, "caCert"),
		TokenReviewerJWT: templateString(linked.Fields, "tokenReviewerJwt"), AllowedAudience: templateString(linked.Fields, "allowedAudience"),
		RetiredGatewayID: templateUUID(linked.Gateway.GatewayID), GatewayID: templateUUID(linked.Gateway.GatewayV2ID),
		GatewayPoolID: templateUUID(linked.Gateway.GatewayPoolID),
	}
	if verify, ok := linked.Fields["verifyTlsCertificate"].(bool); ok {
		template.VerifyTLSCertificate = &verify
	}
	return template, nil
}

func (t identityAuthKubernetesTemplates) AssertDirectHostAllowed(ctx context.Context, host string) error {
	return Resolve[*templateservice.Service](t.w, identityAuthTemplateServiceName).AssertDirectHostAllowed(ctx, host)
}

type identityAuthLDAPTemplates struct{ w *Wiring }

func (t identityAuthLDAPTemplates) ResolveForLink(ctx context.Context, actor *auth.Identity, link identityauthservice.LDAPTemplateLink) (*identityauthservice.LDAPTemplate, error) {
	linked, err := resolveTemplate(ctx, t.w, actor, templateservice.LinkInput{
		OrgID: link.OrgID, TemplateID: link.TemplateID.String(), Method: templatemodels.MethodLDAP, NotFoundLabel: "LDAP",
		AlreadyLinked: link.AlreadyLinked,
	})
	if err != nil {
		return nil, err
	}
	return &identityauthservice.LDAPTemplate{
		ID: link.TemplateID, Name: linked.Name, URL: templateString(linked.Fields, "url"), BindDN: templateString(linked.Fields, "bindDN"),
		BindPass: templateString(linked.Fields, "bindPass"), SearchBase: templateString(linked.Fields, "searchBase"),
		CACert: templateString(linked.Fields, "ldapCaCertificate"),
	}, nil
}
