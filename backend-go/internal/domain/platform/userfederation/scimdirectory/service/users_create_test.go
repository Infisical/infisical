package service

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"testing"

	"github.com/google/uuid"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/scimdirectory/models"
	eventmodels "github.com/infisical/api/internal/domain/platform/userfederation/scimtoken/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/mail"
)

type fakeProvisioner struct {
	account     ProvisionedAccount
	err         error
	provisioned []Provisioning
}

func (f *fakeProvisioner) FindAliasID(context.Context, uuid.UUID, models.AliasType, string) (*uuid.UUID, error) {
	return nil, nil
}

func (f *fakeProvisioner) Provision(_ context.Context, in Provisioning) (*ProvisionedAccount, error) {
	if f.err != nil {
		return nil, f.err
	}
	f.provisioned = append(f.provisioned, in)
	account := f.account
	account.Email = &in.Email
	account.IsActive = in.Active
	return &account, nil
}

type fakeUsage struct {
	seatSyncs []string
	meters    []string
}

func (f *fakeUsage) SyncSeats(_ context.Context, orgID string) {
	f.seatSyncs = append(f.seatSyncs, orgID)
}

func (f *fakeUsage) Emit(_ context.Context, _ string, meter licensemodels.Meter) {
	f.meters = append(f.meters, meter.Key)
}

type fakeMailer struct{ sent []mail.Message }

func (f *fakeMailer) SendMail(_ context.Context, message mail.Message) (mail.Result, error) {
	f.sent = append(f.sent, message)
	return mail.Result{}, nil
}

type fakeRemover struct {
	members map[uuid.UUID]*OrgUserMember
	removed []uuid.UUID
}

func (f *fakeRemover) FindOrgUserMember(_ context.Context, orgID, membershipID uuid.UUID) (*OrgUserMember, error) {
	if m, ok := f.members[membershipID]; ok && m.OrgID == orgID {
		return m, nil
	}
	return nil, nil
}

func (f *fakeRemover) RemoveOrgUserMember(_ context.Context, _, membershipID uuid.UUID) error {
	f.removed = append(f.removed, membershipID)
	delete(f.members, membershipID)
	return nil
}

type provisioningFixture struct {
	*userFixture
	provisioner *fakeProvisioner
	usage       *fakeUsage
	mailer      *fakeMailer
	remover     *fakeRemover
}

func newProvisioningFixture(t *testing.T) *provisioningFixture {
	t.Helper()
	u := newUserFixture(t)
	p := &provisioningFixture{
		userFixture: u,
		provisioner: &fakeProvisioner{account: ProvisionedAccount{UserID: uuid.New(), MembershipID: uuid.New(), IsNewUser: true, IsNewMembership: true}},
		usage:       &fakeUsage{}, mailer: &fakeMailer{}, remover: &fakeRemover{members: map[uuid.UUID]*OrgUserMember{}},
	}
	orgs := fakeOrgs{
		u.orgID:      {IsRoot: true, ScimEnabled: true, SignsInWithSAMLOrOIDC: true, Name: "Acme", Slug: "acme"},
		u.noSSO:      {IsRoot: true, ScimEnabled: true},
		u.disabledSS: {IsRoot: true, SignsInWithSAMLOrOIDC: true},
		u.off:        {IsRoot: true, ScimEnabled: false},
	}
	u.svc = New(t.Context(), slog.New(slog.NewTextHandler(io.Discard, nil)), &Deps{
		Store: u.store, Organizations: orgs, Events: u.events, Users: u.writer,
		Provisioner: p.provisioner, Usage: p.usage, Mailer: p.mailer, Remover: p.remover, SiteURL: "https://app.example.com",
	})
	return p
}

func (p *provisioningFixture) assertNothingProvisioned(t *testing.T) {
	t.Helper()
	if len(p.provisioner.provisioned) != 0 || len(p.events.recorded) != 0 || len(p.usage.seatSyncs) != 0 || len(p.mailer.sent) != 0 {
		t.Fatalf("refused create changed state: %+v %+v %+v %+v", p.provisioner.provisioned, p.events.recorded, p.usage.seatSyncs, p.mailer.sent)
	}
}

func TestCreateUserProvisionsAnInvitedMember(t *testing.T) {
	p := newProvisioningFixture(t)
	first := "Ada"
	member, err := p.svc.CreateUser(t.Context(), p.orgID, NewUser{ExternalID: "ada", Email: " Ada@Acme.com ", FirstName: &first, Active: true})
	if err != nil {
		t.Fatal(err)
	}
	if member.MembershipID != p.provisioner.account.MembershipID || !member.IsActive {
		t.Fatalf("member = %+v", member)
	}
	in := p.provisioner.provisioned[0]
	if in.Email != "ada@acme.com" || in.AliasType != models.AliasSAML || in.ExternalID != "ada" {
		t.Fatalf("provisioning = %+v", in)
	}
	if len(p.events.recorded) != 1 || p.events.recorded[0].eventType != eventmodels.EventCreateUser || p.events.recorded[0].payload["username"] != "ada" {
		t.Fatalf("events = %+v", p.events.recorded)
	}
	if len(p.usage.seatSyncs) != 1 {
		t.Fatalf("seat syncs = %v", p.usage.seatSyncs)
	}
	if len(p.mailer.sent) != 1 || p.mailer.sent[0].Template != mail.TemplateScimUserProvisioned ||
		p.mailer.sent[0].Substitutions.(map[string]any)["callback_url"] != "https://app.example.com/api/v1/sso/redirect/organizations/acme" {
		t.Fatalf("mail = %+v", p.mailer.sent)
	}
}

func TestCreateUserSendsNoInviteForInactiveOrExistingMembers(t *testing.T) {
	p := newProvisioningFixture(t)
	if _, err := p.svc.CreateUser(t.Context(), p.orgID, NewUser{ExternalID: "ada", Email: "ada@acme.com", Active: false}); err != nil {
		t.Fatal(err)
	}
	p.provisioner.account.IsNewMembership = false
	if _, err := p.svc.CreateUser(t.Context(), p.orgID, NewUser{ExternalID: "ada", Email: "ada@acme.com", Active: true}); err != nil {
		t.Fatal(err)
	}
	if len(p.mailer.sent) != 0 {
		t.Fatalf("mail = %+v", p.mailer.sent)
	}
}

func TestCreateUserRefusals(t *testing.T) {
	p := newProvisioningFixture(t)
	assertRefusal(t, func() error {
		_, err := p.svc.CreateUser(t.Context(), p.orgID, NewUser{ExternalID: "ada", Active: true})
		return err
	}(), http.StatusBadRequest, "Invalid request. Missing email.", "")
	assertRefusal(t, func() error {
		_, err := p.svc.CreateUser(t.Context(), p.noSSO, NewUser{ExternalID: "ada", Email: "ada@acme.com", Active: true})
		return err
	}(), http.StatusBadRequest, "Neither SAML or OIDC SSO is configured", "")
	_, err := p.svc.CreateUser(t.Context(), p.orgID, NewUser{ExternalID: "ada", Email: "ada@other.com", Active: true})
	if err == nil {
		t.Fatal("expected unaccepted email domain to be refused")
	}
	p.assertNothingProvisioned(t)
}

func TestCreateUserConcurrentProvisioningIsAConflict(t *testing.T) {
	p := newProvisioningFixture(t)
	p.provisioner.err = ErrConcurrentProvisioning
	_, err := p.svc.CreateUser(t.Context(), p.orgID, NewUser{ExternalID: "ada", Email: "ada@acme.com", Active: true})
	var e *errutil.Error
	if !errors.As(err, &e) || e.Status != http.StatusConflict {
		t.Fatalf("err = %v", err)
	}
	p.assertNothingProvisioned(t)
}

func TestDeleteUserRemovesTheMember(t *testing.T) {
	p := newProvisioningFixture(t)
	id := uuid.New()
	email := "ada@acme.com"
	p.remover.members[id] = &OrgUserMember{MembershipID: id, OrgID: p.orgID, ScimEnabled: true, IsActive: true, Email: &email}
	if err := p.svc.DeleteUser(t.Context(), p.orgID, id.String()); err != nil {
		t.Fatal(err)
	}
	if len(p.remover.removed) != 1 || len(p.usage.seatSyncs) != 1 {
		t.Fatalf("removed = %v, seat syncs = %v", p.remover.removed, p.usage.seatSyncs)
	}
	if got := p.usage.meters; len(got) != 2 || got[0] != licensemodels.MeterSecretIdentities.Key || got[1] != licensemodels.MeterPamIdentities.Key {
		t.Fatalf("meters = %v", got)
	}
	if ev := p.events.recorded; len(ev) != 1 || ev[0].eventType != eventmodels.EventDeleteUser || ev[0].payload["deleted"] != true {
		t.Fatalf("events = %+v", ev)
	}
}

func TestDeleteUserWithNoMatchingMemberRecordsANoOp(t *testing.T) {
	p := newProvisioningFixture(t)
	for _, id := range []string{"not-a-uuid", uuid.NewString()} {
		if err := p.svc.DeleteUser(t.Context(), p.orgID, id); err != nil {
			t.Fatal(err)
		}
	}
	if len(p.remover.removed) != 0 || len(p.events.recorded) != 2 || p.events.recorded[0].payload["deleted"] != false ||
		p.events.recorded[0].payload["detail"] != "No matching organization membership; nothing was deleted" {
		t.Fatalf("removed = %v, events = %+v", p.remover.removed, p.events.recorded)
	}
}

func TestDeleteUserRefusedWhenScimIsDisabled(t *testing.T) {
	p := newProvisioningFixture(t)
	id := uuid.New()
	p.remover.members[id] = &OrgUserMember{MembershipID: id, OrgID: p.orgID, ScimEnabled: false}
	assertRefusal(t, p.svc.DeleteUser(t.Context(), p.orgID, id.String()), http.StatusForbidden, "SCIM is disabled for the organization", "")
	if len(p.remover.removed) != 0 || len(p.events.recorded) != 0 || len(p.usage.seatSyncs) != 0 {
		t.Fatalf("refused delete changed state")
	}
}
