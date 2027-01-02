// Package models holds the PKI resource roles (Admin and Operator on a certificate authority, certificate
// policy or certificate profile), the permission they build and the access grants listed on a resource.
// Spec: backend/src/domains/certificates/cert-manager/ce/models/pki-resource-roles.ts and
// backend/src/services/pki-resource-access.
package models

import (
	"fmt"

	"github.com/infisical/api/internal/platform/errutil"
)

// ResourceType is a PKI resource that carries its own Admin and Operator grants; its value is also the
// memberships.scopeResourceType and the permission subject.
type ResourceType string

const (
	CertificateAuthority ResourceType = "certificate-authority"
	CertificatePolicy    ResourceType = "certificate-policy"
	CertificateProfile   ResourceType = "certificate-profile"
)

// ParseResourceType refuses anything but a managed PKI resource type.
func ParseResourceType(raw string) (ResourceType, bool) {
	switch t := ResourceType(raw); t {
	case CertificateAuthority, CertificatePolicy, CertificateProfile:
		return t, true
	}
	return "", false
}

// Label is how messages name one resource of the type.
func (t ResourceType) Label() string {
	switch t {
	case CertificateAuthority:
		return "certificate authority"
	case CertificatePolicy:
		return "certificate policy"
	case CertificateProfile:
		return "certificate profile"
	}
	return string(t)
}

// NotFound refuses a resource missing from the project.
func (t ResourceType) NotFound(id string) error {
	switch t {
	case CertificateAuthority:
		return errutil.NotFound("Certificate authority with ID '%s' not found.", id)
	case CertificatePolicy:
		return errutil.NotFound("Certificate policy with ID '%s' not found.", id)
	case CertificateProfile:
	}
	return errutil.NotFound("%s with ID '%s' not found.", t.Label(), id)
}

// LastAdminRefusal refuses a change that leaves the resource without an Admin who can act.
func (t ResourceType) LastAdminRefusal() string {
	return fmt.Sprintf("At least one Admin must remain on this %s.", t.Label())
}

// Role is a built-in resource role.
type Role string

const (
	RoleAdmin    Role = "admin"
	RoleOperator Role = "operator"
)

// ParseRole refuses anything but Admin or Operator.
func ParseRole(raw string) (Role, bool) {
	switch r := Role(raw); r {
	case RoleAdmin, RoleOperator:
		return r, true
	}
	return "", false
}

// Action is what the resource permission allows.
type Action string

const (
	ActionRead                   Action = "read"
	ActionEdit                   Action = "edit"
	ActionDelete                 Action = "delete"
	ActionManageDeleteProtection Action = "manage-delete-protection"
	ActionManageAccess           Action = "manage-access"
)

// DeniedMessage explains a refused action and who can grant it.
func DeniedMessage(t ResourceType, name string, action Action) string {
	target := "this " + t.Label()
	if name != "" {
		target = fmt.Sprintf("%s '%s'", t.Label(), name)
	}
	var required, phrase string
	switch action {
	case ActionRead:
		return fmt.Sprintf("You need to be a member of Certificate Manager to view %s. A Product Admin can add you under Access Control.", target)
	case ActionEdit:
		required, phrase = "Operator or Admin", "change it"
	case ActionDelete:
		required, phrase = "Admin", "delete it"
	case ActionManageDeleteProtection:
		required, phrase = "Admin", "change its delete protection"
	case ActionManageAccess:
		required, phrase = "Admin", "manage who has access to it"
	}
	return fmt.Sprintf("You need %s access on %s to %s. An Admin of this %s can grant it under Manage Access, and a Product Admin can use Get admin access to become one.",
		required, target, phrase, t.Label())
}

// Resource is a PKI resource as access control sees it: its id and the name messages show.
type Resource struct {
	ID   string
	Name string
}
