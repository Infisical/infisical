package models

import (
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/permission/project"
)

const ManageAccess = "manage-access"

func rule(subject string, actions ...string) casl.Rule {
	return casl.Rule{Subject: casl.StringList{subject}, Action: actions, ActionIsList: true}
}

var eventActions = []string{"subscribe-to-creation-events", "subscribe-to-update-events", "subscribe-to-deletion-events", "subscribe-to-import-mutation-events"}

var FolderProbes = []casl.Rule{
	rule(project.SubSecrets, "read", "describeSecret", "readValue", "create", "edit", "delete"),
	rule(project.SubSecretFolders, "create", "edit", "delete", ManageAccess),
	rule(project.SubSecretImports, "read", "create", "edit", "delete"),
	rule(project.SubDynamicSecrets, "read-root-credential", "create-root-credential", "edit-root-credential", "delete-root-credential", "lease"),
	rule(project.SubSecretSyncs, "read", "create", "edit", "delete", "sync-secrets", "import-secrets", "remove-secrets"),
	rule(project.SubSecretRotation, "read", "read-generated-credentials", "create", "edit", "delete", "rotate-secrets"),
	rule(project.SubSecretEventSubscriptions, eventActions...),
	rule("honey-tokens", "read", "read-credentials", "create", "edit", "reset", "revoke"),
	rule(project.SubCommits, "read", "perform-rollback"),
}

func (g *Grant) rules(recursiveTable bool) ([]casl.Rule, error) {
	f := g.record.Folder
	role := g.record.Role
	tiers := []Role{List, Read, Edit, Manage, FullAccess}
	tier := slices.Index(tiers, role)
	if tier < 0 {
		return nil, errutil.NotFound("Folder access role '%s' on grant with ID '%s' not found", role, g.record.ID).WithName("FolderRoleInvalid")
	}
	allows := []casl.Rule{rule(project.SubSecrets, "describeSecret"), rule(project.SubTags, "read"), rule(project.SubSecretImports, "read"), rule(project.SubSecretSyncs, "read"), rule(project.SubSecretRotation, "read"), rule("honey-tokens", "read")}
	if tier >= 1 {
		allows = append(allows, rule(project.SubSecrets, "readValue"), rule(project.SubCommits, "read"), rule(project.SubDynamicSecrets, "lease"), rule(project.SubSecretEventSubscriptions, eventActions...))
	}
	if tier >= 2 {
		allows = append(allows, rule(project.SubSecrets, "create", "edit", "delete"), rule(project.SubSecretImports, "create", "edit", "delete"))
		if recursiveTable {
			allows = append(allows, rule(project.SubSecretFolders, "create", "edit"))
		}
	}
	if tier >= 3 {
		allows = append(allows, rule(project.SubSecretRotation, "create", "edit", "delete", "rotate-secrets", "read-generated-credentials"),
			rule(project.SubDynamicSecrets, "read-root-credential", "create-root-credential", "edit-root-credential", "delete-root-credential"),
			rule("honey-tokens", "create", "edit", "reset", "revoke", "read-credentials"),
			rule(project.SubSecretSyncs, "create", "edit", "delete", "sync-secrets", "import-secrets", "remove-secrets"))
	}
	if tier == 4 {
		allows = append(allows, rule(project.SubSecretFolders, ManageAccess, "delete"))
	}
	var secretPath any = f.Path
	if g.record.Recursive {
		secretPath = map[string]any{"$glob": Subtree(f.Path)}
	}
	conditions := map[string]any{"environment": f.Environment, "secretPath": secretPath}
	granted := make(map[string]map[string]bool)
	for i := range allows {
		a := &allows[i]
		a.Conditions = conditions
		if granted[a.Subject[0]] == nil {
			granted[a.Subject[0]] = make(map[string]bool)
		}
		for _, x := range a.Action {
			granted[a.Subject[0]][x] = true
		}
	}
	var denies []casl.Rule
	for i := range FolderProbes {
		probe := &FolderProbes[i]
		var denied []string
		for _, action := range probe.Action {
			if !granted[probe.Subject[0]][action] {
				denied = append(denied, action)
			}
		}
		if len(denied) > 0 {
			d := rule(probe.Subject[0], denied...)
			d.Inverted = true
			d.Conditions = conditions
			denies = append(denies, d)
		}
	}
	return append(denies, allows...), nil
}

func RulesByGrant(grants []*Grant, now time.Time) ([]casl.Rule, map[uuid.UUID][]casl.Rule, error) {
	var ordered []*Grant
	parents := make(map[string]map[string]*Grant)
	for _, grant := range grants {
		if !grant.Active(now) {
			continue
		}
		ordered = append(ordered, grant)
		r := grant.record
		if r.Recursive {
			if parents[r.Folder.Environment] == nil {
				parents[r.Folder.Environment] = make(map[string]*Grant)
			}
			parents[r.Folder.Environment][r.Folder.Path] = grant
		}
	}
	sort.SliceStable(ordered, func(i, j int) bool {
		a, b := ordered[i].record, ordered[j].record
		if a.Recursive != b.Recursive {
			return a.Recursive
		}
		return a.Recursive && len(a.Folder.Path) < len(b.Folder.Path)
	})
	var all []casl.Rule
	byID := make(map[uuid.UUID][]casl.Rule, len(ordered))
	for _, g := range ordered {
		r := g.record
		recursive := r.Recursive
		if !recursive {
			path := r.Folder.Path
			for path != "/" {
				path = path[:strings.LastIndexByte(path, '/')]
				if path == "" {
					path = "/"
				}
				if parent := parents[r.Folder.Environment][path]; parent != nil {
					role := parent.record.Role
					recursive = role == Edit || role == Manage || role == FullAccess
					break
				}
			}
		}
		rules, err := g.rules(recursive)
		if err != nil {
			return nil, nil, err
		}
		all = append(all, rules...)
		byID[r.ID] = rules
	}
	return all, byID, nil
}
