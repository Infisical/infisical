package service_test

import (
	"context"
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/identityauth/service"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// A template read before the write and changed or deleted before the link commits is refused, and
// nothing is linked. Spec: auth-template-links/service.ts assertUnchangedForLink.
func TestTemplateLinkRefusesAChangedTemplate(t *testing.T) {
	races := []struct {
		name    string
		race    func(w *world, templateID uuid.UUID)
		status  int
		message string
	}{
		{"deleted", func(w *world, id uuid.UUID) { w.templateLocks.Delete(id) },
			http.StatusNotFound, "Auth template '%s' was deleted while this request was in progress"},
		{"modified", func(w *world, id uuid.UUID) { w.templateLocks.Put(id, time.Now().Add(time.Minute)) },
			http.StatusConflict, "Auth template '%s' was modified while this request was in progress. Retry the request."},
	}
	methods := []struct {
		name   string
		link   func(t *testing.T, w *world) (templateName string, err error)
		stored func(w *world) bool
	}{
		{"oidc attach", func(_ *testing.T, w *world) (string, error) {
			template := w.useOIDCTemplate()
			_, err := w.svc.AttachOIDC(t.Context(), w.actor, templateAttachInput(w, template.ID))
			return template.Name, err
		}, func(w *world) bool {
			return isStored(w.oidc.FindByIdentityID(context.Background(), w.identity.ID(), pgtx.Primary))
		}},
		{"ldap attach", func(_ *testing.T, w *world) (string, error) {
			w.directory.template = ldapTemplate()
			in := ldapAttachInput(w)
			in.TemplateID = &w.directory.template.ID
			_, err := w.svc.AttachLDAP(t.Context(), w.actor, in)
			return w.directory.template.Name, err
		}, func(w *world) bool {
			return isStored(w.ldap.FindByIdentityID(context.Background(), w.identity.ID(), pgtx.Primary))
		}},
		{"kubernetes attach", func(_ *testing.T, w *world) (string, error) {
			w.k8sTemplate = &service.KubernetesTemplate{
				ID: uuid.New(), Name: "prod", TokenReviewMode: "api", KubernetesHost: "https://template.example.com",
				CACert: "template-ca", TokenReviewerJWT: "template-jwt", AllowedAudience: "template-aud",
			}
			in := kubernetesAttachInput(w)
			in.TemplateID, in.KubernetesHost, in.CACert, in.TokenReviewerJWT, in.AllowedAudience = &w.k8sTemplate.ID, nil, nil, nil, nil
			_, err := w.svc.AttachKubernetes(t.Context(), w.actor, in)
			return w.k8sTemplate.Name, err
		}, func(w *world) bool {
			return isStored(w.kubernetes.FindByIdentityID(context.Background(), w.identity.ID(), pgtx.Primary))
		}},
	}
	for _, method := range methods {
		for _, race := range races {
			t.Run(method.name+" "+race.name, func(t *testing.T) {
				w := newWorld(t)
				w.templateRace = func(id uuid.UUID) { race.race(w, id) }
				name, err := method.link(t, w)
				assertError(t, err, race.status, fmt.Sprintf(race.message, name))
				if method.stored(w) {
					t.Fatal("a config was stored")
				}
			})
		}
	}
}

func TestTemplateLinkOnUpdateRefusesAChangedTemplate(t *testing.T) {
	w := newWorld(t)
	mustAttachLDAP(t, w, ldapAttachInput(w))
	before, _ := w.ldap.FindByIdentityID(t.Context(), w.identity.ID(), pgtx.Primary)
	w.directory.template = ldapTemplate()
	w.templateRace = func(id uuid.UUID) { w.templateLocks.Delete(id) }
	_, err := w.svc.UpdateLDAP(t.Context(), w.actor, &service.LDAPUpdateInput{IdentityID: w.identity.ID(), TemplateID: &w.directory.template.ID})
	assertError(t, err, http.StatusNotFound, "Auth template 'corp' was deleted while this request was in progress")
	after, _ := w.ldap.FindByIdentityID(t.Context(), w.identity.ID(), pgtx.Primary)
	if after.Record().TemplateID != nil || after.Record().URL != before.Record().URL {
		t.Fatalf("config changed: %+v", after.Record())
	}
}

func isStored[M any](config *M, err error) bool { return err != nil || config != nil }
