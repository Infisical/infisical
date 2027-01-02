package models

import (
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/permission/project"
)

type Permission struct {
	Action, Subject             string
	Environment, SecretPathGlob *string
	ConditionsPresent           bool
}

func (p Permission) rule(subject string, actions ...string) casl.Rule {
	var conditions map[string]any
	if p.ConditionsPresent {
		conditions = make(map[string]any)
		if p.Environment != nil {
			conditions["environment"] = *p.Environment
		}
		if p.SecretPathGlob != nil {
			conditions["secretPath"] = map[string]any{"$glob": *p.SecretPathGlob}
		}
	}
	return casl.Rule{Subject: casl.StringList{subject}, Action: actions, ActionIsList: true, Conditions: conditions}
}

func LegacyRules(permissions []Permission) []casl.Rule {
	base := make([]casl.Rule, 0, len(permissions))
	var imports, secrets, dynamic, folders []casl.Rule
	hasFolderRule := false
	for _, p := range permissions {
		switch p.Subject {
		case project.SubSecretFolders:
			hasFolderRule = true
		case project.SubSecrets:
			base = append(base, p.rule(p.Subject, p.Action))
			imports = append(imports, p.rule(project.SubSecretImports, p.Action))
			actions := []string{p.Action}
			if p.Action == "read" {
				actions = append(actions, project.SecretActionReadValue.Name())
			}
			secrets = append(secrets, p.rule(p.Subject, actions...))
			actions = []string{project.DynamicSecretActionReadRootCredential.Name()}
			switch p.Action {
			case "create":
				actions[0] = project.DynamicSecretActionCreateRootCredential.Name()
			case "edit":
				actions = []string{project.DynamicSecretActionEditRootCredential.Name(), project.DynamicSecretActionLease.Name()}
			case "delete":
				actions[0] = project.DynamicSecretActionDeleteRootCredential.Name()
			}
			dynamic = append(dynamic, p.rule(project.SubDynamicSecrets, actions...))
			if p.Action != "read" {
				folders = append(folders, p.rule(project.SubSecretFolders, p.Action))
			}
		default:
			base = append(base, p.rule(p.Subject, p.Action))
		}
	}
	base = append(base, imports...)
	base = append(base, secrets...)
	base = append(base, dynamic...)
	if !hasFolderRule {
		base = append(base, folders...)
	}
	return base
}
