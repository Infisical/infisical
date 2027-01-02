// Package service holds the rules for an org's LDAP sign-in config and its group maps.
// Spec: backend/src/domains/platform/user-federation/ee/services/ldap/service.ts and
// services/helpers/sso-config-lifecycle.ts, whose check order decides which refusal a client sees.
package service

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/ldapconfig/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/ldapconfig/store"
	ssomodels "github.com/infisical/api/internal/domain/platform/userfederation/orgssosettings/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Action is an org permission action on the LDAP subject.
type Action string

const (
	ActionRead   Action = "read"
	ActionCreate Action = "create"
	ActionEdit   Action = "edit"
	ActionDelete Action = "delete"
)

type Permission interface {
	// AssertLdap returns a Forbidden error unless the actor's org is a root org that grants the
	// actor action on LDAP.
	AssertLdap(ctx context.Context, actor *auth.Identity, action Action) error
	// AssertSsoEdit is the same for editing the org's SSO settings.
	AssertSsoEdit(ctx context.Context, actor *auth.Identity) error
}

type License interface {
	GetPlan(ctx context.Context, orgID uuid.UUID) *licensemodels.Plan
	GetResourceLimits(ctx context.Context, orgID uuid.UUID) licensemodels.ResourceLimits
}

// Org is what a config change needs to know about its organization.
type Org struct {
	Name     string
	Settings *ssomodels.Settings
}

type Organizations interface {
	// FindOrg returns (nil, nil) when the org does not exist. The SSO settings come from the
	// primary: a lagging replica could miss Google enforcement just turned on.
	FindOrg(ctx context.Context, orgID uuid.UUID) (*Org, error)
	HasVerifiedEmailDomain(ctx context.Context, orgID uuid.UUID) (bool, error)
}

type Methods interface {
	// ListActiveMethods returns the org's active SAML, OIDC and LDAP configs.
	ListActiveMethods(ctx context.Context, orgID uuid.UUID, from pgtx.ReadFrom) ([]ssomodels.ActiveMethod, error)
}

type Enforcement interface {
	// DisableEnforcement joins tx to turn SSO enforcement and SCIM off, and reports whether either was on.
	DisableEnforcement(ctx context.Context, tx *pgtx.Tx, orgID uuid.UUID) (bool, error)
}

// OrgCipher encrypts under the org's data key.
type OrgCipher interface {
	Encrypt(ctx context.Context, orgID uuid.UUID, plaintext []byte) ([]byte, error)
	Decrypt(ctx context.Context, orgID uuid.UUID, ciphertext []byte) ([]byte, error)
}

// Server is how to reach a directory and bind its service account, in plaintext.
type Server struct {
	URL                  string
	BindDN               string
	BindPass             string
	CaCert               string
	ClientCertificate    string
	ClientKeyCertificate string
}

// DirectoryGroup is a group entry a directory search returned.
type DirectoryGroup struct {
	DN string
	CN string
}

type Directory interface {
	// AssertURLAllowed refuses, with a message for the admin, a URL that points at a local or
	// private address. A host that does not resolve is an error of another kind: see IsRefusal.
	AssertURLAllowed(ctx context.Context, url string) error
	// TestConnection is whether the service account binds. It errors only for a server it refuses
	// to reach or certificates it cannot parse; a directory that is down is false.
	TestConnection(ctx context.Context, server *Server) (bool, error)
	SearchGroups(ctx context.Context, server *Server, base, filter string) ([]DirectoryGroup, error)
}

// Group is an Infisical group of the org.
type Group struct {
	ID   uuid.UUID
	Name string
	Slug string
}

type Groups interface {
	// ListOwnedByOrg returns the groups the org owns, not those a sub-org links from its root.
	ListOwnedByOrg(ctx context.Context, orgID uuid.UUID) ([]Group, error)
	FindByIDs(ctx context.Context, ids []uuid.UUID) ([]Group, error)
}

type Deps struct {
	Store         store.Store
	Runner        pgtx.Runner[store.Store]
	Permission    Permission
	License       License
	Organizations Organizations
	Methods       Methods
	Enforcement   Enforcement
	Cipher        OrgCipher
	Directory     Directory
	Groups        Groups
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger.With(slog.String("service", "ldap-config")), deps: deps}
}

const (
	createPlanRestriction         = "Failed to create LDAP configuration due to plan restriction. Upgrade plan to create LDAP configuration."
	updatePlanRestriction         = "Failed to update LDAP configuration due to plan restriction. Upgrade plan to update LDAP configuration."
	groupMapPlanRestriction       = "Failed to create LDAP group map due to plan restriction. Upgrade plan to create LDAP group map."
	testConnectionPlanRestriction = "Failed to test LDAP connection due to plan restriction. Upgrade plan to test the LDAP connection."
	connectionFailed              = "Failed to establish connection to LDAP directory. Please verify that your credentials are correct."
)

func configNotFound(orgID uuid.UUID) error {
	return errutil.NotFound("LDAP configuration for organization with ID '%s' not found", orgID)
}

func orgLdapNotFound(orgID uuid.UUID) error {
	return errutil.NotFound("Failed to find organization LDAP data in organization with ID '%s'", orgID)
}

func configInOrgNotFound(configID, orgID uuid.UUID) error {
	return errutil.NotFound("Failed to find organization LDAP data with ID '%s' in organization with ID %s", configID, orgID)
}

// IsRefusal is whether err is a refusal meant for the caller (a 4xx), as opposed to a failure
// such as a host that does not resolve.
func IsRefusal(err error) bool {
	var appErr *errutil.Error
	return errors.As(err, &appErr) && appErr.Status < http.StatusInternalServerError
}

// View is what an admin sees: the settings decrypted, without the client key.
type View struct {
	Record                  *models.Record
	BindDN                  string
	BindPass                string
	CaCert                  string
	ClientCertificate       string
	HasClientKeyCertificate bool
}

// Result is a stored config with the org's name, for the audit log.
type Result struct {
	Config           *models.Config
	OrganizationName string
	// SsoEnforcementDisabled is whether an update turned the org's SSO enforcement off.
	SsoEnforcementDisabled bool
}

func (s *Service) GetConfig(ctx context.Context, actor *auth.Identity) (*View, error) {
	if err := s.deps.Permission.AssertLdap(ctx, actor, ActionRead); err != nil {
		return nil, err
	}
	config, err := s.deps.Store.FindByOrgID(ctx, actor.OrgID, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if config == nil {
		return nil, orgLdapNotFound(actor.OrgID)
	}
	server, err := s.decryptServer(ctx, config)
	if err != nil {
		return nil, err
	}
	return &View{
		Record: config.Record(), BindDN: server.BindDN, BindPass: server.BindPass, CaCert: server.CaCert,
		ClientCertificate: server.ClientCertificate, HasClientKeyCertificate: server.ClientKeyCertificate != "",
	}, nil
}

// CreateInput is a new config's settings, with the credentials and certificates in plaintext.
type CreateInput struct {
	Settings             models.Settings
	BindDN               string
	BindPass             string
	CaCert               string
	ClientCertificate    string
	ClientKeyCertificate string
}

func (s *Service) CreateConfig(ctx context.Context, actor *auth.Identity, in *CreateInput) (*Result, error) {
	orgID := actor.OrgID
	org, err := s.authorizeChange(ctx, actor, ActionCreate, createPlanRestriction)
	if err != nil {
		return nil, err
	}
	verified, err := s.deps.Organizations.HasVerifiedEmailDomain(ctx, orgID)
	if err != nil {
		return nil, err
	}
	if !verified {
		return nil, errutil.BadRequest("Verify an email domain for this organization before adding an SSO configuration.").
			WithName("SSO_EMAIL_DOMAIN_NOT_VERIFIED")
	}
	settings := in.Settings
	if settings.IsActive {
		if err := org.Settings.AssertCanActivateConfig(ssomodels.ProviderLDAP); err != nil {
			return nil, err
		}
		if err := s.assertNoOtherActiveMethod(ctx, orgID); err != nil {
			return nil, err
		}
	}
	if err := s.deps.Directory.AssertURLAllowed(ctx, settings.URL); err != nil {
		return nil, err
	}
	encrypt := func(plaintext string) []byte {
		if err != nil {
			return nil
		}
		var ciphertext []byte
		ciphertext, err = s.deps.Cipher.Encrypt(ctx, orgID, []byte(plaintext))
		return ciphertext
	}
	settings.EncryptedLdapBindDN = encrypt(in.BindDN)
	settings.EncryptedLdapBindPass = encrypt(in.BindPass)
	settings.EncryptedLdapCaCertificate = encrypt(in.CaCert)
	if in.ClientCertificate != "" {
		settings.EncryptedLdapClientCertificate = encrypt(in.ClientCertificate)
	}
	if in.ClientKeyCertificate != "" {
		settings.EncryptedLdapClientKeyCertificate = encrypt(in.ClientKeyCertificate)
	}
	if err != nil {
		return nil, err
	}
	config, err := models.New(orgID, settings, time.Now())
	if err != nil {
		return nil, err
	}
	if err := s.assertBinds(ctx, &Server{
		URL: settings.URL, BindDN: in.BindDN, BindPass: in.BindPass, CaCert: in.CaCert,
		ClientCertificate: in.ClientCertificate, ClientKeyCertificate: in.ClientKeyCertificate,
	}); err != nil {
		return nil, err
	}
	created, err := s.deps.Store.Insert(ctx, config)
	if err != nil {
		return nil, err
	}
	return &Result{Config: created, OrganizationName: org.Name}, nil
}

// UpdateInput changes a config; nil fields keep their value. An empty client certificate or key removes it.
type UpdateInput struct {
	IsActive             *bool
	URL                  *string
	SearchBase           *string
	SearchFilter         *string
	GroupSearchBase      *string
	GroupSearchFilter    *string
	UniqueUserAttribute  *string
	BindDN               *string
	BindPass             *string
	CaCert               *string
	ClientCertificate    *string
	ClientKeyCertificate *string
}

func (s *Service) UpdateConfig(ctx context.Context, actor *auth.Identity, in *UpdateInput) (*Result, error) {
	orgID := actor.OrgID
	org, err := s.authorizeChange(ctx, actor, ActionEdit, updatePlanRestriction)
	if err != nil {
		return nil, err
	}
	activating := in.IsActive != nil && *in.IsActive
	// LDAP refuses activating under Google SSO enforcement before it looks the config up.
	if activating {
		if err := org.Settings.AssertCanActivateConfig(ssomodels.ProviderLDAP); err != nil {
			return nil, err
		}
	}
	config, err := s.findForWrite(ctx, orgID)
	if err != nil {
		return nil, err
	}
	if activating && !config.IsActive() {
		if err := s.assertNoOtherActiveMethod(ctx, orgID); err != nil {
			return nil, err
		}
	}
	if in.URL != nil && *in.URL != "" {
		if err := s.deps.Directory.AssertURLAllowed(ctx, *in.URL); err != nil {
			return nil, err
		}
	}
	server, err := s.decryptServer(ctx, config)
	if err != nil {
		return nil, err
	}

	patch := models.Patch{
		IsActive: in.IsActive, URL: in.URL, SearchBase: in.SearchBase, SearchFilter: in.SearchFilter,
		GroupSearchBase: in.GroupSearchBase, GroupSearchFilter: in.GroupSearchFilter, UniqueUserAttribute: in.UniqueUserAttribute,
	}
	credentialsChanged := false
	// replace notes whether a secret the patch sets differs, puts it in the server to test, and
	// returns its ciphertext.
	replace := func(next, current *string) ([]byte, error) {
		credentialsChanged = credentialsChanged || *next != *current
		*current = *next
		return s.deps.Cipher.Encrypt(ctx, orgID, []byte(*next))
	}
	if in.BindDN != nil {
		if patch.EncryptedLdapBindDN, err = replace(in.BindDN, &server.BindDN); err != nil {
			return nil, err
		}
	}
	if in.BindPass != nil {
		if patch.EncryptedLdapBindPass, err = replace(in.BindPass, &server.BindPass); err != nil {
			return nil, err
		}
	}
	for _, certificate := range []struct {
		next    *string
		current *string
		patch   *models.Certificate
	}{
		{in.CaCert, &server.CaCert, &patch.EncryptedLdapCaCertificate},
		{in.ClientCertificate, &server.ClientCertificate, &patch.EncryptedLdapClientCertificate},
		{in.ClientKeyCertificate, &server.ClientKeyCertificate, &patch.EncryptedLdapClientKeyCertificate},
	} {
		if certificate.next == nil {
			continue
		}
		ciphertext, err := replace(certificate.next, certificate.current)
		if err != nil {
			return nil, err
		}
		// An empty certificate or key removes it.
		*certificate.patch = models.Certificate{Set: true}
		if *certificate.next != "" {
			certificate.patch.Value = ciphertext
		}
	}
	change, err := config.Reconfigure(patch, credentialsChanged)
	if err != nil {
		return nil, err
	}
	// Turning enforcement off changes an SSO setting, so it needs the permission that guards that setting.
	if change.EnforcementMustBeDisabled && org.Settings.IsSsoEnforced() {
		if err := s.deps.Permission.AssertSsoEdit(ctx, actor); err != nil {
			return nil, err
		}
	}
	server.URL = config.Record().URL
	// Bound before the write, so a slow directory never holds a pooled connection open in a transaction.
	if err := s.assertBinds(ctx, server); err != nil {
		return nil, err
	}

	result := &Result{OrganizationName: org.Name}
	// The config and the org's enforcement change together, so enforcement is never left on without
	// the config it needs.
	err = s.deps.Runner.Run(ctx, func(ctx context.Context, configs store.Store, tx *pgtx.Tx) error {
		saved, err := configs.SaveConfiguration(ctx, config)
		if err != nil {
			return err
		}
		if saved == nil {
			return configNotFound(orgID)
		}
		result.Config = saved
		if change.EnforcementMustBeDisabled {
			result.SsoEnforcementDisabled, err = s.deps.Enforcement.DisableEnforcement(ctx, tx, orgID)
		}
		return err
	})
	if err != nil {
		return nil, err
	}
	return result, nil
}

func (s *Service) DeleteConfig(ctx context.Context, actor *auth.Identity) (*Result, error) {
	orgID := actor.OrgID
	if err := s.deps.Permission.AssertLdap(ctx, actor, ActionDelete); err != nil {
		return nil, err
	}
	config, err := s.findForWrite(ctx, orgID)
	if err != nil {
		return nil, err
	}
	org, err := s.deps.Organizations.FindOrg(ctx, orgID)
	if err != nil {
		return nil, err
	}
	result := &Result{}
	if org != nil {
		result.OrganizationName = org.Name
		if config.IsActive() && org.Settings.IsSsoEnforced() {
			if err := s.deps.Permission.AssertSsoEdit(ctx, actor); err != nil {
				return nil, err
			}
		}
	}
	// Enforcement and SCIM need an active SSO config, so deleting the active one turns them off. An
	// inactive one may sit beside another method's active config, whose enforcement must stay.
	err = s.deps.Runner.Run(ctx, func(ctx context.Context, configs store.Store, tx *pgtx.Tx) error {
		deleted, err := configs.Delete(ctx, config.ID())
		if err != nil {
			return err
		}
		if deleted == nil {
			return configNotFound(orgID)
		}
		result.Config = deleted
		if config.IsActive() {
			_, err = s.deps.Enforcement.DisableEnforcement(ctx, tx, orgID)
		}
		return err
	})
	if err != nil {
		return nil, err
	}
	return result, nil
}

// TestConnectionInput is a directory to try before saving it.
type TestConnectionInput struct {
	Server Server
}

// TestConnection is whether the service account binds. A host that does not resolve is false, as
// a connection to it would be.
func (s *Service) TestConnection(ctx context.Context, actor *auth.Identity, in *TestConnectionInput) (bool, error) {
	if err := s.deps.Permission.AssertLdap(ctx, actor, ActionCreate); err != nil {
		return false, err
	}
	plan := s.deps.License.GetPlan(ctx, actor.OrgID)
	if err := plan.AssertWithMessage(licensemodels.FeatureLdap, testConnectionPlanRestriction); err != nil {
		return false, err
	}
	if err := s.deps.Directory.AssertURLAllowed(ctx, in.Server.URL); err != nil {
		if IsRefusal(err) {
			return false, err
		}
		return false, nil
	}
	if err := models.AssertMtlsPaired(in.Server.ClientCertificate != "", in.Server.ClientKeyCertificate != ""); err != nil {
		return false, err
	}
	return s.deps.Directory.TestConnection(ctx, &in.Server)
}

// GroupMapView is a group map with the Infisical group it names.
type GroupMapView struct {
	ID           uuid.UUID
	LdapConfigID uuid.UUID
	LdapGroupCN  string
	Group        Group
}

func (s *Service) ListGroupMaps(ctx context.Context, actor *auth.Identity, ldapConfigID uuid.UUID) ([]GroupMapView, error) {
	orgID := actor.OrgID
	if err := s.deps.Permission.AssertLdap(ctx, actor, ActionRead); err != nil {
		return nil, err
	}
	config, err := s.deps.Store.FindInOrg(ctx, ldapConfigID, orgID, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if config == nil {
		return nil, configInOrgNotFound(ldapConfigID, orgID)
	}
	maps, err := s.deps.Store.ListGroupMaps(ctx, config.ID(), pgtx.Replica)
	if err != nil {
		return nil, err
	}
	groupIDs := make([]uuid.UUID, 0, len(maps))
	seen := map[uuid.UUID]bool{}
	for _, groupMap := range maps {
		if !seen[groupMap.GroupID] {
			seen[groupMap.GroupID] = true
			groupIDs = append(groupIDs, groupMap.GroupID)
		}
	}
	groups, err := s.deps.Groups.FindByIDs(ctx, groupIDs)
	if err != nil {
		return nil, err
	}
	groupByID := make(map[uuid.UUID]Group, len(groups))
	for _, group := range groups {
		groupByID[group.ID] = group
	}
	views := make([]GroupMapView, 0, len(maps))
	for _, groupMap := range maps {
		if group, ok := groupByID[groupMap.GroupID]; ok {
			views = append(views, GroupMapView{ID: groupMap.ID, LdapConfigID: config.ID(), LdapGroupCN: groupMap.LdapGroupCN, Group: group})
		}
	}
	return views, nil
}

// GroupMapResult is a group map with its group's slug and the org's name, for the audit log.
type GroupMapResult struct {
	GroupMap         *models.GroupMap
	GroupSlug        string
	OrganizationName string
}

type CreateGroupMapInput struct {
	LdapConfigID uuid.UUID
	LdapGroupCN  string
	GroupSlug    string
}

func (s *Service) CreateGroupMap(ctx context.Context, actor *auth.Identity, in *CreateGroupMapInput) (*GroupMapResult, error) {
	orgID := actor.OrgID
	if err := s.deps.Permission.AssertLdap(ctx, actor, ActionCreate); err != nil {
		return nil, err
	}
	plan := s.deps.License.GetPlan(ctx, orgID)
	if err := plan.AssertWithMessage(licensemodels.FeatureLdap, groupMapPlanRestriction); err != nil {
		return nil, err
	}
	config, err := s.deps.Store.FindInOrg(ctx, in.LdapConfigID, orgID, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if config == nil {
		return nil, orgLdapNotFound(orgID)
	}
	server, err := s.decryptServer(ctx, config)
	if err != nil {
		return nil, err
	}
	if err := config.AssertGroupSearchConfigured(); err != nil {
		return nil, err
	}
	found, err := s.deps.Directory.SearchGroups(ctx, server, config.Record().GroupSearchBase, "(cn="+in.LdapGroupCN+")")
	if err != nil {
		return nil, err
	}
	foundCNs := make([]string, len(found))
	for i, group := range found {
		foundCNs[i] = group.CN
	}
	cn, err := models.MatchCN(in.LdapGroupCN, foundCNs)
	if err != nil {
		return nil, err
	}
	if cn == "" {
		return nil, errutil.NotFound("Failed to find LDAP Group CN")
	}
	group, err := s.findOwnGroup(ctx, orgID, func(candidate Group) bool { return candidate.Slug == in.GroupSlug })
	if err != nil {
		return nil, err
	}
	if group == nil {
		return nil, errutil.NotFound("Failed to find group with slug '%s' in organization with ID '%s'", in.GroupSlug, orgID)
	}
	limits := s.deps.License.GetResourceLimits(ctx, orgID)
	if limits.Max(licensemodels.ResourceLdapGroupMapsPerConfig) != nil {
		used, err := s.deps.Store.CountGroupMaps(ctx, config.ID(), pgtx.Primary)
		if err != nil {
			return nil, err
		}
		if err := limits.AssertWithin(licensemodels.ResourceLdapGroupMapsPerConfig, used, 1, func(limitMax int) string {
			return fmt.Sprintf("This LDAP configuration already has the maximum of %d group mappings. Delete group mappings you no longer use before creating another.", limitMax)
		}); err != nil {
			return nil, err
		}
	}
	groupMap, err := s.deps.Store.InsertGroupMap(ctx, models.NewGroupMap(config.ID(), cn, group.ID))
	if err != nil {
		return nil, err
	}
	if groupMap == nil {
		return nil, errutil.Conflict("LDAP group '%s' is already mapped to group '%s'.", cn, in.GroupSlug)
	}
	result := &GroupMapResult{GroupMap: groupMap, GroupSlug: group.Slug}
	return result, s.nameOrg(ctx, orgID, &result.OrganizationName)
}

func (s *Service) DeleteGroupMap(ctx context.Context, actor *auth.Identity, ldapConfigID, groupMapID uuid.UUID) (*GroupMapResult, error) {
	orgID := actor.OrgID
	if err := s.deps.Permission.AssertLdap(ctx, actor, ActionDelete); err != nil {
		return nil, err
	}
	config, err := s.deps.Store.FindInOrg(ctx, ldapConfigID, orgID, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if config == nil {
		return nil, configInOrgNotFound(ldapConfigID, orgID)
	}
	groupMap, err := s.deps.Store.DeleteGroupMap(ctx, config.ID(), groupMapID)
	if err != nil {
		return nil, err
	}
	if groupMap == nil {
		return nil, errutil.NotFound("LDAP group map with ID '%s' not found in LDAP configuration with ID '%s'", groupMapID, ldapConfigID)
	}
	result := &GroupMapResult{GroupMap: groupMap}
	group, err := s.findOwnGroup(ctx, orgID, func(candidate Group) bool { return candidate.ID == groupMap.GroupID })
	if err != nil {
		return nil, err
	}
	if group != nil {
		result.GroupSlug = group.Slug
	}
	return result, s.nameOrg(ctx, orgID, &result.OrganizationName)
}

// authorizeChange runs the checks a create and an update share, in the order LDAP answers them:
// permission, plan, then the org.
func (s *Service) authorizeChange(ctx context.Context, actor *auth.Identity, action Action, planRestriction string) (*Org, error) {
	if err := s.deps.Permission.AssertLdap(ctx, actor, action); err != nil {
		return nil, err
	}
	plan := s.deps.License.GetPlan(ctx, actor.OrgID)
	if err := plan.AssertWithMessage(licensemodels.FeatureLdap, planRestriction); err != nil {
		return nil, err
	}
	org, err := s.deps.Organizations.FindOrg(ctx, actor.OrgID)
	if err != nil {
		return nil, err
	}
	if org == nil {
		return nil, errutil.NotFound("Could not find organization with ID \"%s\"", actor.OrgID)
	}
	return org, nil
}

// findForWrite reads the primary: the write is built from this read, and a replica may lag the last write.
func (s *Service) findForWrite(ctx context.Context, orgID uuid.UUID) (*models.Config, error) {
	config, err := s.deps.Store.FindByOrgID(ctx, orgID, pgtx.Primary)
	if err != nil {
		return nil, err
	}
	if config == nil {
		return nil, configNotFound(orgID)
	}
	return config, nil
}

// assertNoOtherActiveMethod refuses while the org signs in through SAML or OIDC: an org has one
// active SSO method at a time.
func (s *Service) assertNoOtherActiveMethod(ctx context.Context, orgID uuid.UUID) error {
	active, err := s.deps.Methods.ListActiveMethods(ctx, orgID, pgtx.Primary)
	if err != nil {
		return err
	}
	for _, other := range []ssomodels.Provider{ssomodels.ProviderSAML, ssomodels.ProviderOIDC} {
		for _, method := range active {
			if method.Method == other {
				name := strings.ToUpper(string(other))
				return errutil.Conflict("Cannot activate LDAP SSO because %s SSO is active for this organization. Deactivate %s SSO first.", name, name)
			}
		}
	}
	return nil
}

func (s *Service) assertBinds(ctx context.Context, server *Server) error {
	connected, err := s.deps.Directory.TestConnection(ctx, server)
	if err != nil {
		return err
	}
	if !connected {
		return errutil.BadRequest(connectionFailed)
	}
	return nil
}

func (s *Service) findOwnGroup(ctx context.Context, orgID uuid.UUID, matches func(Group) bool) (*Group, error) {
	groups, err := s.deps.Groups.ListOwnedByOrg(ctx, orgID)
	if err != nil {
		return nil, err
	}
	for _, group := range groups {
		if matches(group) {
			return &group, nil
		}
	}
	return nil, nil
}

// nameOrg sets name to the org's name, or leaves it empty when the org is gone.
func (s *Service) nameOrg(ctx context.Context, orgID uuid.UUID, name *string) error {
	org, err := s.deps.Organizations.FindOrg(ctx, orgID)
	if err == nil && org != nil {
		*name = org.Name
	}
	return err
}

// decryptServer reads how to reach the config's directory; a column with nothing stored is "".
func (s *Service) decryptServer(ctx context.Context, config *models.Config) (*Server, error) {
	rec := config.Record()
	server := &Server{URL: rec.URL}
	for _, field := range []struct {
		ciphertext []byte
		plaintext  *string
	}{
		{rec.EncryptedLdapBindDN, &server.BindDN}, {rec.EncryptedLdapBindPass, &server.BindPass},
		{rec.EncryptedLdapCaCertificate, &server.CaCert}, {rec.EncryptedLdapClientCertificate, &server.ClientCertificate},
		{rec.EncryptedLdapClientKeyCertificate, &server.ClientKeyCertificate},
	} {
		if len(field.ciphertext) == 0 {
			continue
		}
		plaintext, err := s.deps.Cipher.Decrypt(ctx, rec.OrgID, field.ciphertext)
		if err != nil {
			return nil, err
		}
		*field.plaintext = string(plaintext)
	}
	return server, nil
}
