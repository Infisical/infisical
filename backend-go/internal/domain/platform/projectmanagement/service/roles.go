package service

import (
	"context"
	_ "embed"
	"encoding/json"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/projects/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/permission/casl"
)

// The rule order and action/subject shapes are part of the TS role-listing and packed-permission contracts.
//
//go:embed permission_rules.json
var permissionRulesJSON []byte

var rules = loadPermissionRules()

func loadPermissionRules() (out struct {
	Generic, Iac, Pam, Vault, Folder, FolderRecursive map[string][]casl.Rule
	FolderDeny                                        []casl.Rule
	OAuth                                             map[string][]casl.SubjectActions
}) {
	if err := json.Unmarshal(permissionRulesJSON, &out); err != nil {
		panic(err)
	}
	return out
}

type ListedRole struct {
	ID          uuid.UUID       `json:"id"`
	ProjectID   string          `json:"projectId"`
	Name        string          `json:"name"`
	Slug        string          `json:"slug"`
	Description *string         `json:"description"`
	Permissions json.RawMessage `json:"permissions"`
	CreatedAt   time.Time       `json:"createdAt"`
	UpdatedAt   time.Time       `json:"updatedAt"`
	Version     int             `json:"version"`
}

type ListingRoles interface {
	AssertCreateOrgMember(context.Context, *auth.Identity) error
	ListCustomRoles(context.Context, []string) ([]ListedRole, error)
}

func (s *Service) includeRoles(ctx context.Context, actor *auth.Identity, listed []ProjectDetails, ids []string) error {
	if err := s.deps.ListingRoles.AssertCreateOrgMember(ctx, actor); err != nil {
		return err
	}
	custom, err := s.deps.ListingRoles.ListCustomRoles(ctx, ids)
	if err != nil {
		return err
	}
	byProject := make(map[string][]ListedRole)
	for _, role := range custom {
		byProject[role.ProjectID] = append(byProject[role.ProjectID], role)
	}
	for i := range listed {
		p := listed[i].Project
		builtIn, err := builtInRoles(p, time.Now())
		if err != nil {
			return err
		}
		listed[i].Roles = append(byProject[p.ID()], builtIn...)
	}
	return nil
}

type roleLabel struct{ slug, name, description string }

func builtInRoles(p *models.Project, now time.Time) ([]ListedRole, error) {
	return builtInRolesOf(p.Type(), p.ID(), now)
}

// TemplateBuiltInRoles are the built-in roles a project template of the type lists first.
func TemplateBuiltInRoles(t models.Type) ([]ListedRole, error) {
	return builtInRolesOf(t, "project-template", time.Now())
}

func builtInRolesOf(projectType models.Type, projectID string, now time.Time) ([]ListedRole, error) {
	admin := roleLabel{"admin", "Admin", "Full administrative access over a project"}
	member := roleLabel{"member", "Member", "Limited read/write role in a project"}
	viewer := roleLabel{"viewer", "Viewer", "Only read role in a project"}
	noAccess := roleLabel{"no-access", "No Access", "No access to any resources in the project"}
	labels := []roleLabel{admin, member, viewer, noAccess}
	table := rules.Generic
	switch projectType {
	case models.TypeKMS:
		labels = []roleLabel{admin, member, {"cryptographic-operator", "Cryptographic Operator", "Perform cryptographic operations, such as encryption and signing, in a project"}, viewer, noAccess}
	case models.TypeSecretScanning:
		for i, description := range []string{"Full administrative access over secret scanning", "Limited read/write role in secret scanning", "Only read role in secret scanning", "No access to any resources in secret scanning"} {
			labels[i].description = description
		}
	case models.TypeAgentVault:
		admin.description = "Full administrative access over this project"
		member.description = "Create sessions over the access bundles they're granted"
		labels = []roleLabel{admin, member}
	case models.TypeIacManagement:
		admin.description = "Full access: settings, access control, environment variables, raw state, state import and force-unlock"
		viewer.description = "Read runs, variables and state summaries"
		labels = []roleLabel{admin, {"iac-operator", "Operator", "Start runs, confirm applies, edit Terraform variables and lock the project"},
			{"iac-planner", "Planner", "Start plans and read their results, without applying"}, viewer}
		table = rules.Iac
	default:
	}
	result := make([]ListedRole, 0, len(labels))
	for _, label := range labels {
		permissions, err := json.Marshal(table[label.slug])
		if err != nil {
			return nil, err
		}
		result = append(result, ListedRole{ID: uuid.New(), ProjectID: projectID, Name: label.name, Slug: label.slug,
			Description: &label.description, Permissions: permissions, CreatedAt: now, UpdatedAt: now, Version: 1})
	}
	return result, nil
}
