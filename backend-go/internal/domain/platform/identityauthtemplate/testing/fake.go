// Package identityauthtemplatetest holds the in-memory stores and the store contract.
package identityauthtemplatetest

import (
	"context"
	"maps"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/infisical/api/internal/domain/platform/identityauthtemplate/models"
	"github.com/infisical/api/internal/domain/platform/identityauthtemplate/store"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// FakeConfig is an auth config a template may link, with the columns template writes set.
type FakeConfig struct {
	AuthMethod string
	OrgID      string
	TemplateID *string
	Usage      store.Usage
	Columns    map[string]any
}

// FakeStore implements store.Store and store.LinkStore in memory, sharing the link state.
type FakeStore struct {
	mu        sync.Mutex
	templates map[string]models.Record
	configs   []*FakeConfig
	// OrgTree maps a sub-org to its root org, for CountInOrgTree.
	OrgTree map[string]string
	clock   time.Time
}

func NewFakeStore() *FakeStore {
	return &FakeStore{templates: map[string]models.Record{}, OrgTree: map[string]string{}, clock: time.Unix(1700000000, 0).UTC()}
}

func (f *FakeStore) tick() time.Time {
	f.clock = f.clock.Add(time.Second)
	return f.clock
}

// AddConfig links an identity's config of the method to the template.
func (f *FakeStore) AddConfig(cfg *FakeConfig) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if cfg.Columns == nil {
		cfg.Columns = map[string]any{}
	}
	f.configs = append(f.configs, cfg)
}

// Config returns a copy of the identity's config of the method, or nil.
func (f *FakeStore) Config(authMethod, identityID string) *FakeConfig {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, c := range f.configs {
		if c.AuthMethod == authMethod && c.Usage.IdentityID == identityID {
			cp := *c
			cp.Columns = maps.Clone(c.Columns)
			return &cp
		}
	}
	return nil
}

// Snapshot captures the state and returns a function that puts it back.
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	templates := maps.Clone(f.templates)
	configs := make([]*FakeConfig, len(f.configs))
	for i, c := range f.configs {
		cp := *c
		cp.Columns = maps.Clone(c.Columns)
		configs[i] = &cp
	}
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.templates, f.configs = templates, configs
	}
}

func (f *FakeStore) Insert(_ context.Context, t *models.Template) (*models.Template, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r := t.Record()
	now := f.tick()
	r.CreatedAt, r.UpdatedAt = now, now
	f.templates[r.ID] = r
	return models.RestoreTemplate(&r), nil
}

func (f *FakeStore) Update(_ context.Context, id string, c store.Change) (*models.Template, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.templates[id]
	if !ok {
		return nil, nil //nolint:nilnil // a missing row is not an error
	}
	if c.Name == nil && c.EncryptedFields == nil && c.Gateway == nil {
		return models.RestoreTemplate(&r), nil
	}
	if c.Name != nil {
		r.Name = *c.Name
	}
	if c.EncryptedFields != nil {
		r.EncryptedFields = c.EncryptedFields
	}
	if c.Gateway != nil {
		r.Gateway = *c.Gateway
	}
	r.UpdatedAt = f.tick()
	f.templates[id] = r
	return models.RestoreTemplate(&r), nil
}

func (f *FakeStore) DeleteByID(_ context.Context, id string) (*models.Template, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.templates[id]
	if !ok {
		return nil, nil //nolint:nilnil // a missing row is not an error
	}
	delete(f.templates, id)
	return models.RestoreTemplate(&r), nil
}

func (f *FakeStore) FindInOrg(_ context.Context, id, orgID string, _ pgtx.ReadFrom) (*models.Template, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.templates[id]
	if !ok || r.OrgID != orgID {
		return nil, nil //nolint:nilnil // a missing row is not an error
	}
	return models.RestoreTemplate(&r), nil
}

func (f *FakeStore) FindByIDForUpdate(_ context.Context, id string) (*models.Template, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.templates[id]
	if !ok {
		return nil, nil //nolint:nilnil // a missing row is not an error
	}
	return models.RestoreTemplate(&r), nil
}

func (f *FakeStore) newestFirst(keep func(models.Record) bool) []*models.Template {
	var recs []models.Record
	for id := range f.templates {
		if keep(f.templates[id]) {
			recs = append(recs, f.templates[id])
		}
	}
	sort.Slice(recs, func(i, j int) bool { return recs[i].CreatedAt.After(recs[j].CreatedAt) })
	out := make([]*models.Template, len(recs))
	for i := range recs {
		out[i] = models.RestoreTemplate(&recs[i])
	}
	return out
}

func (f *FakeStore) ListByOrg(_ context.Context, orgID string, page store.Page) ([]*models.Template, int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	all := f.newestFirst(func(r models.Record) bool {
		return r.OrgID == orgID && strings.Contains(strings.ToLower(r.Name), strings.ToLower(page.Search))
	})
	total := len(all)
	if page.Offset != nil {
		all = all[min(*page.Offset, len(all)):]
	}
	if page.Limit != nil {
		all = all[:min(*page.Limit, len(all))]
	}
	return all, total, nil
}

func (f *FakeStore) CountInOrgTree(_ context.Context, rootOrgID string) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for id := range f.templates {
		if orgID := f.templates[id].OrgID; orgID == rootOrgID || f.OrgTree[orgID] == rootOrgID {
			n++
		}
	}
	return n, nil
}

func (f *FakeStore) ListByAuthMethod(_ context.Context, orgID, authMethod string) ([]*models.Template, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.newestFirst(func(r models.Record) bool { return r.OrgID == orgID && r.AuthMethod == authMethod }), nil
}

func (f *FakeStore) FindUsages(_ context.Context, templateID, authMethod string, _ pgtx.ReadFrom) ([]store.Usage, error) {
	if !models.IsSupportedMethod(authMethod) {
		return nil, errutil.BadRequest("Templates with auth method '%s' are not supported", authMethod)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []store.Usage
	for _, c := range f.configs {
		if c.AuthMethod == authMethod && c.TemplateID != nil && *c.TemplateID == templateID {
			out = append(out, c.Usage)
		}
	}
	return out, nil
}

func (f *FakeStore) apply(authMethod string, link store.Link, columns map[string]any) []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	var ids []string
	for _, c := range f.configs {
		if c.AuthMethod != authMethod || c.TemplateID == nil || *c.TemplateID != link.TemplateID {
			continue
		}
		if link.IdentityIDs != nil && !slices.Contains(link.IdentityIDs, c.Usage.IdentityID) {
			continue
		}
		for k, v := range columns {
			if k == "templateId" {
				c.TemplateID = nil
				continue
			}
			c.Columns[k] = v
		}
		ids = append(ids, c.Usage.IdentityID)
	}
	return ids
}

func (f *FakeStore) ApplyLDAP(_ context.Context, link store.Link, p *store.LDAPPatch) ([]string, error) {
	columns := map[string]any{}
	if p.URL != nil {
		columns["url"] = *p.URL
	}
	if p.SearchBase != nil {
		columns["searchBase"] = *p.SearchBase
	}
	if p.EncryptedBindDN != nil {
		columns["encryptedBindDN"] = p.EncryptedBindDN
	}
	if p.EncryptedBindPass != nil {
		columns["encryptedBindPass"] = p.EncryptedBindPass
	}
	if p.EncryptedLDAPCACertificate != nil {
		columns["encryptedLdapCaCertificate"] = p.EncryptedLDAPCACertificate
	}
	return f.apply(string(models.MethodLDAP), link, columns), nil
}

func (f *FakeStore) ApplyKubernetes(_ context.Context, link store.Link, p *store.KubernetesPatch) ([]string, error) {
	return f.apply(string(models.MethodKubernetes), link, map[string]any{
		"kubernetesHost": p.KubernetesHost, "tokenReviewMode": p.TokenReviewMode, "allowedAudience": p.AllowedAudience,
		"verifyTlsCertificate": p.VerifyTLSCertificate, "encryptedKubernetesCaCertificate": p.EncryptedKubernetesCACertificate,
		"encryptedKubernetesTokenReviewerJwt": p.EncryptedKubernetesTokenReviewerJWT,
		"isTokenReviewerJwtTemplateSourced":   p.IsTokenReviewerJWTTemplateSourced,
		"gatewayV2Id":                         p.Gateway.GatewayV2ID, "gatewayPoolId": p.Gateway.GatewayPoolID,
	}), nil
}

func (f *FakeStore) ApplyOIDC(_ context.Context, link store.Link, p *store.OIDCPatch) ([]string, error) {
	return f.apply(string(models.MethodOIDC), link, map[string]any{
		"oidcDiscoveryUrl": p.DiscoveryURL, "boundIssuer": p.BoundIssuer, "boundAudiences": p.BoundAudiences,
		"encryptedCaCertificate": p.EncryptedCACertificate,
	}), nil
}

func (f *FakeStore) Unlink(_ context.Context, authMethod string, link store.Link) ([]string, error) {
	if !models.IsSupportedMethod(authMethod) {
		return nil, errutil.BadRequest("Templates with auth method '%s' are not supported", authMethod)
	}
	return f.apply(authMethod, link, map[string]any{"templateId": nil}), nil
}
