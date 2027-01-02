// Package service manages machine identity auth templates and resolves them for the auth configs
// that link them. A field edit is copied into every linked config in one transaction.
// Spec: backend/src/domains/platform/machine-identities/ee/services/auth-templates/service.ts.
package service

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"maps"
	"slices"
	"strings"
	"time"

	identityauthmodels "github.com/infisical/api/internal/domain/platform/identityauth/models"
	"github.com/infisical/api/internal/domain/platform/identityauthtemplate/models"
	"github.com/infisical/api/internal/domain/platform/identityauthtemplate/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Action is an org permission action on the machine identity auth template subject.
type Action string

const (
	ActionList   Action = "list-templates"
	ActionEdit   Action = "edit-templates"
	ActionCreate Action = "create-templates"
	ActionDelete Action = "delete-templates"
	ActionUnlink Action = "unlink-templates"
	ActionAttach Action = "attach-templates"
)

const (
	// PlanMessage refuses template use on a plan without the feature.
	PlanMessage      = "Failed to use identity auth template due to plan restriction. Upgrade plan to access machine identity auth templates."
	templateNotFound = "Template not found"
)

type Plan struct {
	AuthTemplates bool
	Gateway       bool
	GatewayPool   bool
}

type Plans interface {
	Plan(ctx context.Context, orgID string) (Plan, error)
}

// TemplateCap is the plan's cap on templates across a root org and its sub-orgs.
type TemplateCap interface {
	IsCapped(ctx context.Context, orgID string) bool
	AssertWithin(ctx context.Context, orgID string, used int) error
}

// OrgPermissions asserts the actor holds an org action: the template actions, and attaching a
// gateway or gateway pool.
type OrgPermissions interface {
	AssertTemplateAction(ctx context.Context, actor *auth.Identity, orgID string, action Action) error
	AssertAttachGateway(ctx context.Context, actor *auth.Identity, orgID string) error
	AssertAttachGatewayPool(ctx context.Context, actor *auth.Identity, orgID string) error
}

// IdentityAccess applies the check for editing an identity's auth, with the legacy privilege
// boundary, to an identity a template edit would rewrite.
type IdentityAccess interface {
	AssertEditAuth(ctx context.Context, actor *auth.Identity, orgID string, usage store.Usage, boundaryMessage string) error
}

type InstanceAdmins interface {
	AdminIdentityIDs(ctx context.Context) ([]string, error)
}

type Orgs interface {
	RootOrgID(ctx context.Context, orgID string) (string, error)
}

type Cipher interface {
	Encrypt(plainText []byte) ([]byte, error)
	Decrypt(cipherText []byte) ([]byte, error)
}

type OrgCipher interface {
	OrganizationCipher(ctx context.Context, orgID string) (Cipher, error)
}

// URLGuard refuses a host Infisical may not dial. AssertResolvable also refuses a host that does
// not resolve, naming the field.
type URLGuard interface {
	AssertAllowed(ctx context.Context, rawURL string) error
	AssertResolvable(ctx context.Context, rawURL, fieldLabel string) error
}

// Gateways checks a template's gateway or pool exists in the org and may be attached.
type Gateways interface {
	AssertIndividualGatewayAllowed(ctx context.Context, orgID string, gatewayID, previousGatewayID *string) error
	GatewayExists(ctx context.Context, orgID, gatewayID string) (bool, error)
	PoolExists(ctx context.Context, orgID, poolID string) (bool, error)
}

type Stores struct {
	Templates store.Store
	Links     store.LinkStore
}

type Deps struct {
	Tx             pgtx.Runner[Stores]
	Stores         Stores
	Plans          Plans
	Cap            TemplateCap
	Permissions    OrgPermissions
	IdentityAccess IdentityAccess
	InstanceAdmins InstanceAdmins
	Orgs           Orgs
	Cipher         OrgCipher
	URLGuard       URLGuard
	Gateways       Gateways
}

type Service struct {
	deps   *Deps
	logger *slog.Logger
	now    func() time.Time
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{deps: deps, logger: logger, now: time.Now}
}

// View is a template with its decrypted fields, credentials redacted.
type View struct {
	Template *models.Template
	Fields   map[string]any
}

// Propagation is what a template edit, delete or unlink wrote, for per-identity audit entries.
// TemplateName is the name the template had before the edit.
type Propagation struct {
	AuthMethod   string
	TemplateID   string
	TemplateName string
	Identities   []PropagatedIdentity
}

type PropagatedIdentity struct {
	ID   string
	Name string
}

func buildPropagation(t *models.Template, identityIDs []string, linked []store.Usage) *Propagation {
	p := &Propagation{AuthMethod: t.AuthMethod(), TemplateID: t.ID(), TemplateName: t.Name(), Identities: []PropagatedIdentity{}}
	for _, id := range identityIDs {
		name := ""
		for _, u := range linked {
			if u.IdentityID == id {
				name = u.IdentityName
			}
		}
		p.Identities = append(p.Identities, PropagatedIdentity{ID: id, Name: name})
	}
	return p
}

func (s *Service) checkPlan(ctx context.Context, orgID string) (Plan, error) {
	plan, err := s.deps.Plans.Plan(ctx, orgID)
	if err != nil {
		return Plan{}, err
	}
	if !plan.AuthTemplates {
		return Plan{}, errutil.BadRequest(PlanMessage)
	}
	return plan, nil
}

func (s *Service) findTemplate(ctx context.Context, templateID, orgID string) (*models.Template, error) {
	t, err := s.deps.Stores.Templates.FindInOrg(ctx, templateID, orgID, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if t == nil {
		return nil, errutil.NotFound(templateNotFound)
	}
	return t, nil
}

func (s *Service) decrypt(cipher Cipher, t *models.Template) (map[string]any, error) {
	plain, err := cipher.Decrypt(t.EncryptedFields())
	if err != nil {
		return nil, err
	}
	fields := map[string]any{}
	if err := json.Unmarshal(plain, &fields); err != nil {
		return nil, errutil.InternalServer("Failed to read identity auth template").WithErrf("identityauthtemplate.decrypt(id=%s): %w", t.ID(), err)
	}
	return fields, nil
}

func encryptJSON(cipher Cipher, fields map[string]any) ([]byte, error) {
	plain, err := json.Marshal(fields)
	if err != nil {
		return nil, errutil.InternalServer("Failed to store identity auth template").WithErrf("identityauthtemplate.encryptJSON: %w", err)
	}
	return cipher.Encrypt(plain)
}

func (s *Service) view(cipher Cipher, t *models.Template) (*View, error) {
	fields, err := s.decrypt(cipher, t)
	if err != nil {
		return nil, err
	}
	return &View{Template: t, Fields: t.RedactedFields(t.WithGatewayFields(fields))}, nil
}

type CreateInput struct {
	Name       string
	AuthMethod models.Method
	// Fields are validated for the method's shape by the handler.
	Fields map[string]any
}

func (s *Service) Create(ctx context.Context, actor *auth.Identity, in CreateInput) (*View, error) {
	orgID := actor.OrgID.String()
	plan, err := s.checkPlan(ctx, orgID)
	if err != nil {
		return nil, err
	}
	if err := s.deps.Permissions.AssertTemplateAction(ctx, actor, orgID, ActionCreate); err != nil {
		return nil, err
	}
	if s.deps.Cap.IsCapped(ctx, orgID) {
		rootOrgID, err := s.deps.Orgs.RootOrgID(ctx, orgID)
		if err != nil {
			return nil, err
		}
		used, err := s.deps.Stores.Templates.CountInOrgTree(ctx, rootOrgID)
		if err != nil {
			return nil, err
		}
		if err := s.deps.Cap.AssertWithin(ctx, orgID, used); err != nil {
			return nil, err
		}
	}

	fields := maps.Clone(in.Fields)
	var gateway models.GatewayColumns
	switch in.AuthMethod {
	case models.MethodKubernetes:
		if _, ok := fields["verifyTlsCertificate"].(bool); !ok {
			fields["verifyTlsCertificate"] = str(fields, "caCert") != ""
		}
		if err := assertKubernetesConnection(fields); err != nil {
			return nil, err
		}
		if isDirectDial(fields) {
			if err := s.deps.URLGuard.AssertAllowed(ctx, withKubernetesHostScheme(str(fields, "kubernetesHost"))); err != nil {
				return nil, err
			}
		}
		if str(fields, "gatewayId") != "" || str(fields, "gatewayPoolId") != "" {
			if gateway, err = s.resolveGateway(ctx, actor, orgID, plan, fields, nil); err != nil {
				return nil, err
			}
		}
	case models.MethodOIDC:
		if err := s.deps.URLGuard.AssertResolvable(ctx, str(fields, "oidcDiscoveryUrl"), "OIDC discovery URL"); err != nil {
			return nil, err
		}
	case models.MethodLDAP:
		if err := s.deps.URLGuard.AssertResolvable(ctx, str(fields, "url"), "LDAP URL"); err != nil {
			return nil, err
		}
	}

	cipher, err := s.deps.Cipher.OrganizationCipher(ctx, orgID)
	if err != nil {
		return nil, err
	}
	stored := models.StoredFields(fields)
	encrypted, err := encryptJSON(cipher, stored)
	if err != nil {
		return nil, err
	}
	created, err := s.deps.Stores.Templates.Insert(ctx, models.NewTemplate(orgID, in.Name, string(in.AuthMethod), encrypted, gateway.GatewayV2ID, gateway.GatewayPoolID, s.now().UTC()))
	if err != nil {
		return nil, err
	}
	return &View{Template: created, Fields: created.RedactedFields(created.WithGatewayFields(stored))}, nil
}

type UpdateInput struct {
	TemplateID string
	Name       *string
	// Patch holds only the fields the request set; a key set to nil clears it.
	Patch map[string]any
}

func (s *Service) Update(ctx context.Context, actor *auth.Identity, in UpdateInput) (*View, *Propagation, error) {
	plan, err := s.checkPlan(ctx, actor.OrgID.String())
	if err != nil {
		return nil, nil, err
	}
	template, err := s.findTemplate(ctx, in.TemplateID, actor.OrgID.String())
	if err != nil {
		return nil, nil, err
	}
	orgID, method := template.OrgID(), models.Method(template.AuthMethod())
	if err := s.deps.Permissions.AssertTemplateAction(ctx, actor, orgID, ActionEdit); err != nil {
		return nil, nil, err
	}
	cipher, err := s.deps.Cipher.OrganizationCipher(ctx, orgID)
	if err != nil {
		return nil, nil, err
	}
	patch := in.Patch
	if len(patch) == 0 {
		patch = nil
	}
	if patch != nil {
		if err := template.AssertPatchKeys(slices.Sorted(maps.Keys(patch))); err != nil {
			return nil, nil, err
		}
	}

	var linked []store.Usage
	if patch != nil {
		// The primary, so a link that just committed is checked here rather than tripping the
		// conflict check inside the transaction.
		if linked, err = s.deps.Stores.Templates.FindUsages(ctx, template.ID(), string(method), pgtx.Primary); err != nil {
			return nil, nil, err
		}
	}
	checked := make([]string, len(linked))
	for i, u := range linked {
		checked[i] = u.IdentityID
	}
	if err := s.assertMayRewriteLinkedIdentities(ctx, actor, template, linked); err != nil {
		return nil, nil, err
	}

	decrypted, err := s.decrypt(cipher, template)
	if err != nil {
		return nil, nil, err
	}
	current := template.WithGatewayFields(decrypted)
	merged := maps.Clone(current)
	maps.Copy(merged, patch)

	var (
		gatewayUpdate *models.GatewayColumns
		k8sPatch      *store.KubernetesPatch
		oidcPatch     *store.OIDCPatch
		ldapPatch     *store.LDAPPatch
	)
	encrypt := func(value string) ([]byte, error) { return cipher.Encrypt([]byte(value)) }
	encryptOrNil := func(value string) ([]byte, error) {
		if value == "" {
			return nil, nil
		}
		return encrypt(value)
	}

	switch {
	case patch != nil && method == models.MethodKubernetes:
		_, verifySet := patch["verifyTlsCertificate"]
		if _, caSet := patch["caCert"]; !verifySet && caSet {
			merged["verifyTlsCertificate"] = str(patch, "caCert") != ""
		}
		if err := assertKubernetesConnection(merged); err != nil {
			return nil, nil, err
		}
		_, gatewaySet := patch["gatewayId"]
		_, poolSet := patch["gatewayPoolId"]
		if gatewaySet || poolSet {
			columns, err := s.resolveGateway(ctx, actor, orgID, plan, merged, template.GatewayColumns().GatewayV2ID)
			if err != nil {
				return nil, nil, err
			}
			gatewayUpdate = &columns
		}
		// Every patch copies the merged host into the linked configs, and a gateway delete clears
		// the columns without this code running, so a private host left without its gateway is
		// caught on any edit.
		if isDirectDial(merged) {
			if err := s.deps.URLGuard.AssertAllowed(ctx, withKubernetesHostScheme(str(merged, "kubernetesHost"))); err != nil {
				return nil, nil, err
			}
		}
		p := store.KubernetesPatch{
			TokenReviewMode: str(merged, "tokenReviewMode"), AllowedAudience: str(merged, "allowedAudience"),
			IsTokenReviewerJWTTemplateSourced: str(merged, "tokenReviewerJwt") != "", Gateway: template.GatewayColumns(),
		}
		if host := str(merged, "kubernetesHost"); host != "" {
			p.KubernetesHost = &host
		}
		if verify, ok := merged["verifyTlsCertificate"].(bool); ok {
			p.VerifyTLSCertificate = verify
		} else {
			p.VerifyTLSCertificate = str(merged, "caCert") != ""
		}
		if p.EncryptedKubernetesCACertificate, err = encryptOrNil(str(merged, "caCert")); err != nil {
			return nil, nil, err
		}
		if p.EncryptedKubernetesTokenReviewerJWT, err = encryptOrNil(str(merged, "tokenReviewerJwt")); err != nil {
			return nil, nil, err
		}
		if gatewayUpdate != nil {
			p.Gateway = *gatewayUpdate
		}
		k8sPatch = &p
	case patch != nil && method == models.MethodLDAP:
		if strings.TrimSpace(str(merged, "url")) != strings.TrimSpace(str(current, "url")) {
			if _, ok := patch["bindPass"]; !ok {
				return nil, nil, errutil.BadRequest("Changing an LDAP auth template's URL requires supplying bindPass. The stored bind password cannot be read back, and the new URL is applied to every identity linked to this template.")
			}
		}
		p := store.LDAPPatch{}
		if _, ok := patch["url"]; ok {
			if err := s.deps.URLGuard.AssertResolvable(ctx, str(merged, "url"), "LDAP URL"); err != nil {
				return nil, nil, err
			}
			url := str(merged, "url")
			p.URL = &url
		}
		if _, ok := patch["searchBase"]; ok {
			searchBase := str(merged, "searchBase")
			p.SearchBase = &searchBase
		}
		for key, target := range map[string]*[]byte{"bindDN": &p.EncryptedBindDN, "bindPass": &p.EncryptedBindPass, "ldapCaCertificate": &p.EncryptedLDAPCACertificate} {
			if _, ok := patch[key]; ok {
				if *target, err = encrypt(str(merged, key)); err != nil {
					return nil, nil, err
				}
			}
		}
		ldapPatch = &p
	case patch != nil && method == models.MethodOIDC:
		// Every patch copies the whole merged connection, so the URL is checked on each one.
		if err := s.deps.URLGuard.AssertResolvable(ctx, str(merged, "oidcDiscoveryUrl"), "OIDC discovery URL"); err != nil {
			return nil, nil, err
		}
		p := store.OIDCPatch{DiscoveryURL: str(merged, "oidcDiscoveryUrl"), BoundIssuer: str(merged, "boundIssuer"), BoundAudiences: str(merged, "boundAudiences")}
		if p.EncryptedCACertificate, err = encryptOrNil(str(merged, "caCert")); err != nil {
			return nil, nil, err
		}
		oidcPatch = &p
	}

	var encryptedFields []byte
	if patch != nil {
		if encryptedFields, err = encryptJSON(cipher, models.StoredFields(merged)); err != nil {
			return nil, nil, err
		}
	}

	var updated *models.Template
	var propagated []string
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if patch != nil {
			// The template row is locked before the configs, the order a link takes them in.
			locked, err := st.Templates.FindByIDForUpdate(ctx, template.ID())
			if err != nil {
				return err
			}
			if locked == nil {
				return errutil.NotFound(templateNotFound)
			}
			usages, err := st.Templates.FindUsages(ctx, template.ID(), string(method), pgtx.Primary)
			if err != nil {
				return err
			}
			now := make([]string, len(usages))
			for i, u := range usages {
				now[i] = u.IdentityID
			}
			if err := template.AssertNoLinksSince(checked, now); err != nil {
				return err
			}
		}
		written, err := st.Templates.Update(ctx, template.ID(), store.Change{Name: in.Name, EncryptedFields: encryptedFields, Gateway: gatewayUpdate})
		if err != nil {
			return err
		}
		if written == nil {
			return errutil.NotFound(templateNotFound)
		}
		updated = written
		link := store.Link{TemplateID: template.ID(), IdentityIDs: checked}
		switch {
		case ldapPatch != nil && !ldapPatch.IsEmpty():
			propagated, err = st.Links.ApplyLDAP(ctx, link, ldapPatch)
		case k8sPatch != nil:
			propagated, err = st.Links.ApplyKubernetes(ctx, link, k8sPatch)
		case oidcPatch != nil:
			propagated, err = st.Links.ApplyOIDC(ctx, link, oidcPatch)
		}
		return err
	})
	if err != nil {
		return nil, nil, err
	}
	fields := merged
	if gatewayUpdate != nil {
		fields = updated.WithGatewayFields(models.StoredFields(merged))
	}
	return &View{Template: updated, Fields: updated.RedactedFields(fields)}, buildPropagation(template, propagated, linked), nil
}

// Deleted names the template a delete removed.
type Deleted struct {
	ID   string
	Name string
}

func (s *Service) Delete(ctx context.Context, actor *auth.Identity, templateID string) (*Deleted, *Propagation, error) {
	if _, err := s.checkPlan(ctx, actor.OrgID.String()); err != nil {
		return nil, nil, err
	}
	template, err := s.findTemplate(ctx, templateID, actor.OrgID.String())
	if err != nil {
		return nil, nil, err
	}
	if err := s.deps.Permissions.AssertTemplateAction(ctx, actor, template.OrgID(), ActionDelete); err != nil {
		return nil, nil, err
	}
	linked, err := s.findSupportedUsages(ctx, template)
	if err != nil {
		return nil, nil, err
	}
	var unlinked []string
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		locked, err := st.Templates.FindByIDForUpdate(ctx, templateID)
		if err != nil {
			return err
		}
		if locked == nil {
			return errutil.NotFound(templateNotFound)
		}
		// Linked configs keep the settings they copied, so their identities keep logging in.
		if unlinked, err = st.Links.Unlink(ctx, template.AuthMethod(), store.Link{TemplateID: templateID}); err != nil {
			return err
		}
		_, err = st.Templates.DeleteByID(ctx, templateID)
		return err
	})
	if err != nil {
		return nil, nil, err
	}
	return &Deleted{ID: template.ID(), Name: template.Name()}, buildPropagation(template, unlinked, linked), nil
}

func (s *Service) Get(ctx context.Context, actor *auth.Identity, templateID string) (*View, error) {
	if _, err := s.checkPlan(ctx, actor.OrgID.String()); err != nil {
		return nil, err
	}
	template, err := s.findTemplate(ctx, templateID, actor.OrgID.String())
	if err != nil {
		return nil, err
	}
	if err := s.deps.Permissions.AssertTemplateAction(ctx, actor, template.OrgID(), ActionList); err != nil {
		return nil, err
	}
	cipher, err := s.deps.Cipher.OrganizationCipher(ctx, template.OrgID())
	if err != nil {
		return nil, err
	}
	return s.view(cipher, template)
}

func (s *Service) views(ctx context.Context, orgID string, templates []*models.Template) ([]*View, error) {
	cipher, err := s.deps.Cipher.OrganizationCipher(ctx, orgID)
	if err != nil {
		return nil, err
	}
	out := make([]*View, 0, len(templates))
	for _, t := range templates {
		v, err := s.view(cipher, t)
		if err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, nil
}

func (s *Service) List(ctx context.Context, actor *auth.Identity, page store.Page) ([]*View, int, error) {
	orgID := actor.OrgID.String()
	if _, err := s.checkPlan(ctx, orgID); err != nil {
		return nil, 0, err
	}
	if err := s.deps.Permissions.AssertTemplateAction(ctx, actor, orgID, ActionList); err != nil {
		return nil, 0, err
	}
	templates, total, err := s.deps.Stores.Templates.ListByOrg(ctx, orgID, page)
	if err != nil {
		return nil, 0, err
	}
	views, err := s.views(ctx, orgID, templates)
	return views, total, err
}

func (s *Service) ListByAuthMethod(ctx context.Context, actor *auth.Identity, method models.Method) ([]*View, error) {
	orgID := actor.OrgID.String()
	if _, err := s.checkPlan(ctx, orgID); err != nil {
		return nil, err
	}
	if err := s.deps.Permissions.AssertTemplateAction(ctx, actor, orgID, ActionAttach); err != nil {
		return nil, err
	}
	templates, err := s.deps.Stores.Templates.ListByAuthMethod(ctx, orgID, string(method))
	if err != nil {
		return nil, err
	}
	return s.views(ctx, orgID, templates)
}

func (s *Service) ListUsages(ctx context.Context, actor *auth.Identity, templateID string) ([]store.Usage, error) {
	orgID := actor.OrgID.String()
	if _, err := s.checkPlan(ctx, orgID); err != nil {
		return nil, err
	}
	if err := s.deps.Permissions.AssertTemplateAction(ctx, actor, orgID, ActionList); err != nil {
		return nil, err
	}
	template, err := s.findTemplate(ctx, templateID, orgID)
	if err != nil {
		return nil, err
	}
	return s.findSupportedUsages(ctx, template)
}

func (s *Service) UnlinkUsages(ctx context.Context, actor *auth.Identity, templateID string, identityIDs []string) (*Propagation, error) {
	orgID := actor.OrgID.String()
	if _, err := s.checkPlan(ctx, orgID); err != nil {
		return nil, err
	}
	if err := s.deps.Permissions.AssertTemplateAction(ctx, actor, orgID, ActionUnlink); err != nil {
		return nil, err
	}
	template, err := s.findTemplate(ctx, templateID, orgID)
	if err != nil {
		return nil, err
	}
	linked, err := s.findSupportedUsages(ctx, template)
	if err != nil {
		return nil, err
	}
	if identityIDs == nil {
		identityIDs = []string{}
	}
	var unlinked []string
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		unlinked, err = st.Links.Unlink(ctx, template.AuthMethod(), store.Link{TemplateID: templateID, IdentityIDs: identityIDs})
		return err
	})
	if err != nil {
		return nil, err
	}
	return buildPropagation(template, unlinked, linked), nil
}

// Linked is a template resolved for an auth config to link: its decrypted settings, credentials
// included, and its gateway columns.
type Linked struct {
	ID      string
	Name    string
	Fields  map[string]any
	Gateway models.GatewayColumns
	// UpdatedAt is the version that was read, which the link write checks is still current.
	UpdatedAt time.Time
}

type LinkInput struct {
	OrgID      string
	TemplateID string
	Method     models.Method
	// NotFoundLabel names the method in the not-found message ("LDAP", "OIDC", "Kubernetes").
	NotFoundLabel string
	// AlreadyLinked skips the plan check, so routine config edits keep working after the plan
	// drops the feature.
	AlreadyLinked bool
}

// ResolveForLink checks, in order, the plan, AttachTemplates, then that the template exists with
// this method.
func (s *Service) ResolveForLink(ctx context.Context, actor *auth.Identity, in LinkInput) (*Linked, error) {
	plan, err := s.deps.Plans.Plan(ctx, in.OrgID)
	if err != nil {
		return nil, err
	}
	if !in.AlreadyLinked && !plan.AuthTemplates {
		return nil, errutil.BadRequest(PlanMessage)
	}
	if err := s.deps.Permissions.AssertTemplateAction(ctx, actor, in.OrgID, ActionAttach); err != nil {
		return nil, err
	}
	template, err := s.deps.Stores.Templates.FindInOrg(ctx, in.TemplateID, in.OrgID, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if template == nil || template.AuthMethod() != string(in.Method) {
		return nil, errutil.NotFound("%s auth template with ID '%s' not found", in.NotFoundLabel, in.TemplateID)
	}
	cipher, err := s.deps.Cipher.OrganizationCipher(ctx, in.OrgID)
	if err != nil {
		return nil, err
	}
	fields, err := s.decrypt(cipher, template)
	if err != nil {
		return nil, err
	}
	return &Linked{ID: template.ID(), Name: template.Name(), Fields: fields, Gateway: template.GatewayColumns(), UpdatedAt: template.UpdatedAt()}, nil
}

// FindName is empty when the template is gone.
func (s *Service) FindName(ctx context.Context, orgID, templateID string) (string, error) {
	template, err := s.deps.Stores.Templates.FindInOrg(ctx, templateID, orgID, pgtx.Replica)
	if err != nil || template == nil {
		return "", err
	}
	return template.Name(), nil
}

// AssertDirectHostAllowed refuses a Kubernetes host the platform may not dial itself.
func (s *Service) AssertDirectHostAllowed(ctx context.Context, host string) error {
	return s.deps.URLGuard.AssertAllowed(ctx, withKubernetesHostScheme(host))
}

// A method without a config store would leave its linked identities pointing at a deleted template.
func (s *Service) findSupportedUsages(ctx context.Context, t *models.Template) ([]store.Usage, error) {
	if !models.IsSupportedMethod(t.AuthMethod()) {
		return nil, errutil.BadRequest("Templates with auth method '%s' are not supported", t.AuthMethod())
	}
	return s.deps.Stores.Templates.FindUsages(ctx, t.ID(), t.AuthMethod(), pgtx.Replica)
}

// A field patch rewrites every linked identity's auth, so EditTemplates alone would let an editor
// point them at an LDAP server or OIDC issuer they control and log in as them. A server admin
// identity is changed only by a server admin.
func (s *Service) assertMayRewriteLinkedIdentities(ctx context.Context, actor *auth.Identity, t *models.Template, linked []store.Usage) error {
	if len(linked) > 0 && !actor.IsSuperAdmin {
		adminIDs, err := s.deps.InstanceAdmins.AdminIdentityIDs(ctx)
		if err != nil {
			return err
		}
		for _, u := range linked {
			if slices.Contains(adminIDs, u.IdentityID) {
				return errutil.Forbidden("Auth template '%s' is linked to server admin identity '%s'. Ask a server admin to update it, or unlink the identity from the template first.", t.Name(), u.IdentityName).WithName("PermissionDenied")
			}
		}
	}
	for _, u := range linked {
		if err := s.deps.IdentityAccess.AssertEditAuth(ctx, actor, t.OrgID(), u, "Failed to update auth template linked to identity with more privileged role"); err != nil {
			return err
		}
	}
	return nil
}

// resolveGateway checks the author could attach the gateway directly and answers the columns it
// resolves to; a gateway edit also clears the retired v1 pin, or a v1-pinned template could never
// be repointed.
func (s *Service) resolveGateway(ctx context.Context, actor *auth.Identity, orgID string, plan Plan, fields map[string]any, previousGatewayID *string) (models.GatewayColumns, error) {
	gatewayID, poolID := str(fields, "gatewayId"), str(fields, "gatewayPoolId")
	if gatewayID != "" {
		if !plan.Gateway {
			return models.GatewayColumns{}, errutil.BadRequest("Your current plan does not support gateway usage with identity k8s auth. Please upgrade your plan or contact Infisical Sales for assistance.")
		}
		if err := s.deps.Permissions.AssertAttachGateway(ctx, actor, orgID); err != nil {
			return models.GatewayColumns{}, err
		}
	}
	if poolID != "" {
		if !plan.GatewayPool {
			return models.GatewayColumns{}, errutil.BadRequest("Your current plan does not support gateway pools. Please upgrade to an Enterprise plan.")
		}
		if err := s.deps.Permissions.AssertAttachGatewayPool(ctx, actor, orgID); err != nil {
			return models.GatewayColumns{}, err
		}
	}
	if err := s.deps.Gateways.AssertIndividualGatewayAllowed(ctx, orgID, optional(gatewayID), previousGatewayID); err != nil {
		return models.GatewayColumns{}, err
	}
	var columns models.GatewayColumns
	if gatewayID != "" && poolID == "" {
		exists, err := s.deps.Gateways.GatewayExists(ctx, orgID, gatewayID)
		if err != nil {
			return models.GatewayColumns{}, err
		}
		if !exists {
			return models.GatewayColumns{}, errutil.BadRequest("Gateway with ID '%s' was not found. It was either deleted, or created on the legacy gateway system, which is no longer supported. Deploy a new gateway under Organization Settings > Networking and select it on this resource, or remove the gateway to connect directly.", gatewayID)
		}
		columns.GatewayV2ID = &gatewayID
	}
	if poolID != "" {
		exists, err := s.deps.Gateways.PoolExists(ctx, orgID, poolID)
		if err != nil {
			return models.GatewayColumns{}, err
		}
		if !exists {
			return models.GatewayColumns{}, errutil.BadRequest("Gateway pool with ID '%s' was not found in this organization. Select an existing gateway pool for the template.", poolID)
		}
		columns.GatewayPoolID = &poolID
	}
	return columns, nil
}

func assertKubernetesConnection(fields map[string]any) error {
	conn := identityauthmodels.KubernetesConnectionFields{
		TokenReviewMode: identityauthmodels.KubernetesTokenReviewMode(str(fields, "tokenReviewMode")),
		KubernetesHost:  str(fields, "kubernetesHost"), CACert: str(fields, "caCert"),
		HasGateway: str(fields, "gatewayId") != "", HasGatewayPool: str(fields, "gatewayPoolId") != "",
	}
	if verify, ok := fields["verifyTlsCertificate"].(bool); ok {
		conn.VerifyTLSCertificate = &verify
	}
	if issues := identityauthmodels.ValidateKubernetesConnection(conn); len(issues) > 0 {
		return errutil.BadRequest("%s", issues[0].Message)
	}
	return nil
}

func optional(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

func str(fields map[string]any, key string) string {
	if v, ok := fields[key].(string); ok {
		return v
	}
	return ""
}

func isDirectDial(fields map[string]any) bool {
	mode := str(fields, "tokenReviewMode")
	return (mode == "" || mode == "api") && str(fields, "kubernetesHost") != "" && str(fields, "gatewayId") == "" && str(fields, "gatewayPoolId") == ""
}

// withKubernetesHostScheme is the host as the dial sites send it: a bare host is dialed over https.
func withKubernetesHostScheme(host string) string {
	if strings.Contains(host, "://") {
		return host
	}
	return fmt.Sprintf("https://%s", host)
}
