package providers

import (
	"regexp"

	"github.com/infisical/api/internal/platform/errutil"
)

const (
	invalidKMSKeyID  = "Invalid KMS Key ID"
	invalidTagKey    = "Invalid resource tag key: keys can only contain Unicode letters, digits, white space and any of the following: _.:/=+@-"
	invalidTagValue  = "Invalid resource tag value: tag values can only contain Unicode letters, digits, white space and any of the following: _.:/=+@-"
	maxResourceTags  = 50
	manyToOneNoTags  = `Syncing secret metadata is not supported with "Many-to-One" mapping behavior.`
	syncOptionsField = "syncOptions"
)

var (
	kmsKeyID        = regexp.MustCompile(`^[a-zA-Z0-9:/_\-]+$`)
	resourceTagText = regexp.MustCompile(`^[a-zA-Z0-9\s.:/_=+\-@]+$`)
)

// optionalBool adds an invalid_type issue when name is present and not a boolean.
func optionalBool(issues *[]errutil.Issue, options map[string]any, name string) {
	if v, ok := options[name]; ok && v != nil {
		if _, isBool := v.(bool); !isBool {
			*issues = append(*issues, errutil.InvalidType("boolean", jsonType(v), syncOptionsField, name))
		}
	}
}

// stringIssues applies a Zod string's min, max and refine checks in order; Zod reports each that fails.
func stringIssues(value string, minimum, maximum int, minMsg, maxMsg string, valid bool, refineMsg string, path ...any) []errutil.Issue {
	var issues []errutil.Issue
	if len([]rune(value)) < minimum {
		issues = append(issues, errutil.TooSmall(errutil.SizeString, minimum, minMsg, path...))
	}
	if len([]rune(value)) > maximum {
		issues = append(issues, errutil.TooBig(errutil.SizeString, maximum, maxMsg, path...))
	}
	if !valid {
		issues = append(issues, errutil.Custom(refineMsg, path...))
	}
	return issues
}

// parseSecretsManagerOptions mirrors AwsSecretsManagerSyncOptionsSchema.
func parseSecretsManagerOptions(options map[string]any) (map[string]any, error) {
	var issues []errutil.Issue
	if v, ok := options["keyId"]; ok && v != nil {
		keyID, isString := v.(string)
		if !isString {
			issues = append(issues, errutil.InvalidType("string", jsonType(v), syncOptionsField, "keyId"))
		} else {
			issues = append(issues, stringIssues(keyID, 1, 256, invalidKMSKeyID, invalidKMSKeyID, kmsKeyID.MatchString(keyID), invalidKMSKeyID, syncOptionsField, "keyId")...)
		}
	}
	if v, ok := options["tags"]; ok && v != nil {
		issues = append(issues, tagIssues(v)...)
	}
	optionalBool(&issues, options, "syncSecretMetadataAsTags")
	optionalBool(&issues, options, "preserveFolderStructure")
	if len(issues) > 0 {
		return nil, errutil.Issues(issues...)
	}
	return options, nil
}

func tagIssues(v any) []errutil.Issue {
	tags, isArray := v.([]any)
	if !isArray {
		return []errutil.Issue{errutil.InvalidType("array", jsonType(v), syncOptionsField, "tags")}
	}
	var issues []errutil.Issue
	keys := map[string]bool{}
	for i, raw := range tags {
		tag, isObject := raw.(map[string]any)
		if !isObject {
			issues = append(issues, errutil.InvalidType("object", jsonType(raw), syncOptionsField, "tags", i))
			continue
		}
		key, keyOK := tag["key"].(string)
		switch {
		case tag["key"] == nil:
			issues = append(issues, errutil.Required("string", syncOptionsField, "tags", i, "key"))
		case !keyOK:
			issues = append(issues, errutil.InvalidType("string", jsonType(tag["key"]), syncOptionsField, "tags", i, "key"))
		default:
			issues = append(issues, stringIssues(key, 1, 128, "Tag key required", "Tag key cannot exceed 128 characters", resourceTagText.MatchString(key), invalidTagKey, syncOptionsField, "tags", i, "key")...)
		}
		value, valueOK := tag["value"].(string)
		switch {
		case tag["value"] == nil:
			issues = append(issues, errutil.Required("string", syncOptionsField, "tags", i, "value"))
		case !valueOK:
			issues = append(issues, errutil.InvalidType("string", jsonType(tag["value"]), syncOptionsField, "tags", i, "value"))
		default:
			issues = append(issues, stringIssues(value, 0, 256, "", "Tag value cannot exceed 256 characters", value == "" || resourceTagText.MatchString(value), invalidTagValue, syncOptionsField, "tags", i, "value")...)
		}
		keys[key] = true
	}
	if len(tags) > maxResourceTags {
		issues = append(issues, errutil.TooBig(errutil.SizeArray, maxResourceTags, "", syncOptionsField, "tags"))
	}
	if len(issues) == 0 && len(keys) != len(tags) {
		issues = append(issues, errutil.Custom("Tag keys must be unique", syncOptionsField, "tags"))
	}
	return issues
}

// checkSecretsManagerRequest is the cross-field refinement of the create and update schemas.
func checkSecretsManagerRequest(config, options map[string]any) error {
	if config["mappingBehavior"] == "many-to-one" && options["syncSecretMetadataAsTags"] == true {
		return errutil.Issues(errutil.Custom(manyToOneNoTags))
	}
	return nil
}

// parseAzureKeyVaultOptions mirrors AzureKeyVaultSyncOptionsSchema.
func parseAzureKeyVaultOptions(options map[string]any) (map[string]any, error) {
	var issues []errutil.Issue
	optionalBool(&issues, options, "disableCertificateImport")
	if len(issues) > 0 {
		return nil, errutil.Issues(issues...)
	}
	return options, nil
}
