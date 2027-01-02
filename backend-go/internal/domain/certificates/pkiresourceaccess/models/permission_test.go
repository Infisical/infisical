package models_test

import (
	"testing"

	"github.com/infisical/api/internal/domain/certificates/pkiresourceaccess/models"
)

func TestNewPermission(t *testing.T) {
	base := models.PermissionInput{ResourceType: models.CertificateAuthority, IsProductMember: true}

	member, err := models.NewPermission(base)
	if err != nil || !member.Can(models.ActionRead) || member.Can(models.ActionEdit) {
		t.Fatalf("member: %v", err)
	}

	admin := base
	admin.HasMembership, admin.ActiveRoles = true, []models.HeldRole{{Slug: "admin"}}
	p, _ := models.NewPermission(admin)
	if !p.Can(models.ActionManageDeleteProtection) || !p.Can(models.ActionDelete) {
		t.Fatal("CA admin should manage delete protection")
	}
	admin.ResourceType = models.CertificatePolicy
	p, _ = models.NewPermission(admin)
	if p.Can(models.ActionManageDeleteProtection) || !p.Can(models.ActionManageAccess) {
		t.Fatal("policy admin has no delete protection")
	}

	projectAdmin := base
	projectAdmin.IsProjectAdmin = true
	p, _ = models.NewPermission(projectAdmin)
	if !p.Can(models.ActionManageAccess) || p.Can(models.ActionEdit) || !p.IsProjectAdmin() {
		t.Fatal("a Product Admin reads and manages access only")
	}

	delegated := admin
	delegated.Delegated, delegated.OAuthScopes = true, []string{models.OAuthScopeRead}
	p, _ = models.NewPermission(delegated)
	if !p.Can(models.ActionRead) || p.Can(models.ActionEdit) || p.Can(models.ActionManageAccess) {
		t.Fatal("a read scope narrows to read")
	}

	custom := base
	custom.HasMembership, custom.ActiveRoles = true, []models.HeldRole{{Slug: "x", Custom: true}}
	if _, err := models.NewPermission(custom); err == nil || err.Error() == "" {
		t.Fatal("custom roles are refused")
	}
	unknown := base
	unknown.HasMembership, unknown.ActiveRoles = true, []models.HeldRole{{Slug: "owner"}}
	if _, err := models.NewPermission(unknown); err == nil {
		t.Fatal("unknown slug is refused")
	}
	if _, err := models.NewPermission(models.PermissionInput{ResourceType: models.CertificateProfile}); err == nil {
		t.Fatal("non-members are refused")
	}
}

func TestDeniedMessage(t *testing.T) {
	cases := map[models.Action]string{
		models.ActionRead:   "You need to be a member of Certificate Manager to view certificate profile 'web'. A Product Admin can add you under Access Control.",
		models.ActionEdit:   "You need Operator or Admin access on certificate profile 'web' to change it. An Admin of this certificate profile can grant it under Manage Access, and a Product Admin can use Get admin access to become one.",
		models.ActionDelete: "You need Admin access on certificate profile 'web' to delete it. An Admin of this certificate profile can grant it under Manage Access, and a Product Admin can use Get admin access to become one.",
	}
	for action, want := range cases {
		if got := models.DeniedMessage(models.CertificateProfile, "web", action); got != want {
			t.Errorf("%s: %q", action, got)
		}
	}
	if got := models.DeniedMessage(models.CertificatePolicy, "", models.ActionManageAccess); got != "You need Admin access on this certificate policy to manage who has access to it. An Admin of this certificate policy can grant it under Manage Access, and a Product Admin can use Get admin access to become one." {
		t.Errorf("unnamed: %q", got)
	}
}
