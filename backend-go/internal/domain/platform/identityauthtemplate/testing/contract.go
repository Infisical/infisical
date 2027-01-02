package identityauthtemplatetest

import (
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/identityauthtemplate/models"
	"github.com/infisical/api/internal/domain/platform/identityauthtemplate/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Fixtures makes the rows the contract needs: an org (a real row for Postgres, any id for the
// fake) and an identity whose OIDC config links a template.
type Fixtures struct {
	NewOrg     func(t *testing.T) string
	LinkedOIDC func(t *testing.T, orgID, templateID, identityName string) string
}

func newTemplate(orgID, name string, method models.Method) *models.Template {
	return models.NewTemplate(orgID, name, string(method), []byte("cipher"), nil, nil, time.Now().UTC())
}

// RunStoreContract is the behaviour every store.Store and store.LinkStore pair must have.
func RunStoreContract(t *testing.T, s store.Store, links store.LinkStore, fx Fixtures) {
	t.Helper()
	ctx := t.Context()

	t.Run("insert, find in org, rename", func(t *testing.T) {
		org := fx.NewOrg(t)
		created, err := s.Insert(ctx, newTemplate(org, "ldap-a", models.MethodLDAP))
		if err != nil || created.Name() != "ldap-a" || created.CreatedAt().IsZero() {
			t.Fatalf("Insert: %+v %v", created, err)
		}
		found, err := s.FindInOrg(ctx, created.ID(), org, pgtx.Primary)
		if err != nil || found == nil || string(found.EncryptedFields()) != "cipher" {
			t.Fatalf("FindInOrg: %+v %v", found, err)
		}
		other, err := s.FindInOrg(ctx, created.ID(), fx.NewOrg(t), pgtx.Primary)
		if err != nil || other != nil {
			t.Fatalf("FindInOrg other org: %+v %v", other, err)
		}
		if bad, err := s.FindInOrg(ctx, "not-a-uuid", org, pgtx.Primary); err != nil || bad != nil {
			t.Fatalf("FindInOrg malformed: %+v %v", bad, err)
		}
		name := "ldap-b"
		updated, err := s.Update(ctx, created.ID(), store.Change{Name: &name})
		if err != nil || updated.Name() != "ldap-b" || string(updated.EncryptedFields()) != "cipher" {
			t.Fatalf("Update: %+v %v", updated, err)
		}
		unchanged, err := s.Update(ctx, created.ID(), store.Change{})
		if err != nil || unchanged.Name() != "ldap-b" {
			t.Fatalf("empty Update: %+v %v", unchanged, err)
		}
		gone, err := s.Update(ctx, uuid.NewString(), store.Change{Name: &name})
		if err != nil || gone != nil {
			t.Fatalf("Update missing: %+v %v", gone, err)
		}
	})

	t.Run("list pages newest first with search, counts, by method", func(t *testing.T) {
		org := fx.NewOrg(t)
		for _, n := range []string{"Alpha", "beta", "alphabet"} {
			if _, err := s.Insert(ctx, newTemplate(org, n, models.MethodOIDC)); err != nil {
				t.Fatal(err)
			}
			time.Sleep(2 * time.Millisecond)
		}
		if _, err := s.Insert(ctx, newTemplate(org, "k8s", models.MethodKubernetes)); err != nil {
			t.Fatal(err)
		}
		limit := 1
		page, total, err := s.ListByOrg(ctx, org, store.Page{Search: "ALPHA", Limit: &limit})
		if err != nil || total != 2 || len(page) != 1 || page[0].Name() != "alphabet" {
			t.Fatalf("ListByOrg: %d %v %v", total, names(page), err)
		}
		count, err := s.CountInOrgTree(ctx, org)
		if err != nil || count != 4 {
			t.Fatalf("CountInOrgTree: %d %v", count, err)
		}
		oidc, err := s.ListByAuthMethod(ctx, org, "oidc")
		if err != nil || !slices.Equal(names(oidc), []string{"alphabet", "beta", "Alpha"}) {
			t.Fatalf("ListByAuthMethod: %v %v", names(oidc), err)
		}
	})

	t.Run("usages, apply and unlink", func(t *testing.T) {
		org := fx.NewOrg(t)
		tpl, err := s.Insert(ctx, newTemplate(org, "oidc", models.MethodOIDC))
		if err != nil {
			t.Fatal(err)
		}
		first := fx.LinkedOIDC(t, org, tpl.ID(), "id-one")
		second := fx.LinkedOIDC(t, org, tpl.ID(), "id-two")
		usages, err := s.FindUsages(ctx, tpl.ID(), "oidc", pgtx.Primary)
		if err != nil || len(usages) != 2 {
			t.Fatalf("FindUsages: %+v %v", usages, err)
		}
		if _, err := s.FindUsages(ctx, tpl.ID(), "aws", pgtx.Primary); err == nil {
			t.Fatal("FindUsages accepted an unsupported method")
		}
		applied, err := links.ApplyOIDC(ctx, store.Link{TemplateID: tpl.ID(), IdentityIDs: []string{first}},
			store.OIDCPatch{DiscoveryURL: "https://idp.example.com", BoundIssuer: "iss"})
		if err != nil || !slices.Equal(applied, []string{first}) {
			t.Fatalf("ApplyOIDC: %v %v", applied, err)
		}
		unlinked, err := links.Unlink(ctx, "oidc", store.Link{TemplateID: tpl.ID(), IdentityIDs: []string{second}})
		if err != nil || !slices.Equal(unlinked, []string{second}) {
			t.Fatalf("Unlink: %v %v", unlinked, err)
		}
		rest, err := links.Unlink(ctx, "oidc", store.Link{TemplateID: tpl.ID()})
		if err != nil || !slices.Equal(rest, []string{first}) {
			t.Fatalf("Unlink all: %v %v", rest, err)
		}
		locked, err := s.FindByIDForUpdate(ctx, tpl.ID())
		if err != nil || locked == nil {
			t.Fatalf("FindByIDForUpdate: %+v %v", locked, err)
		}
		deleted, err := s.DeleteByID(ctx, tpl.ID())
		if err != nil || deleted == nil {
			t.Fatalf("DeleteByID: %+v %v", deleted, err)
		}
		if again, err := s.DeleteByID(ctx, tpl.ID()); err != nil || again != nil {
			t.Fatalf("DeleteByID twice: %+v %v", again, err)
		}
	})
}

func names(ts []*models.Template) []string {
	out := make([]string, len(ts))
	for i, t := range ts {
		out[i] = t.Name()
	}
	return out
}
