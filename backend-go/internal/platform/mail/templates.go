// Package mail renders Infisical's emails and sends them over SMTP.
// Spec: backend/src/services/smtp/ and backend/src/domains/lib/mail/.
//
// Each email is a Go html/template file under templates/, named after the template it renders and
// wrapped by templates/layout.html. They were ported from the react-email components of the TS
// backend: same text, same variables, same inline styles.
package mail

import (
	"bytes"
	"embed"
	"encoding/json"
	"fmt"
	"html/template"
	"math"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Template names one email. The values are the ones the TS backend uses (SmtpTemplates).
type Template string

const (
	TemplateSignupEmailVerification                  Template = "signupEmailVerification"
	TemplateSignupExistingAccount                    Template = "signupExistingAccount"
	TemplateEmailVerification                        Template = "emailVerification"
	TemplateEmailChangeRequestNotification           Template = "emailChangeRequestNotification"
	TemplateEmailChangeExistingAccount               Template = "emailChangeExistingAccount"
	TemplateSecretReminder                           Template = "secretReminder"
	TemplateEmailMfa                                 Template = "emailMfa"
	TemplateMfaRecoveryCodeUsed                      Template = "mfaRecoveryCodeUsed"
	TemplateUnlockAccount                            Template = "unlockAccount"
	TemplateAccessApprovalRequestUpdated             Template = "accessApprovalRequestUpdated"
	TemplateAccessPamRequestBypassed                 Template = "accessPamRequestBypassed"
	TemplateAccessPamRequestAutoApproved             Template = "accessPamRequestAutoApproved"
	TemplateAccessPamRequest                         Template = "accessPamRequest"
	TemplatePkiApprovalRequestNeedsReview            Template = "pkiApprovalRequestNeedsReview"
	TemplatePkiApprovalRequestDecided                Template = "pkiApprovalRequestDecided"
	TemplateNewDeviceJoin                            Template = "newDevice"
	TemplateLegacyPkiDeprecation                     Template = "legacyPkiDeprecation"
	TemplateNativeIntegrationDeprecationOrgAdmin     Template = "nativeIntegrationDeprecationOrgAdmin"
	TemplateNativeIntegrationDeprecationProjectAdmin Template = "nativeIntegrationDeprecationProjectAdmin"
	TemplateOrgInvite                                Template = "organizationInvitation"
	TemplateSubOrgInvite                             Template = "subOrganizationInvitation"
	TemplateOrgAssignment                            Template = "organizationAssignment"
	TemplateOAuthPasswordReset                       Template = "oAuthPasswordReset"
	TemplateResetPassword                            Template = "passwordReset"
	TemplateSetupPassword                            Template = "passwordSetup"
	TemplateSecretLeakIncident                       Template = "secretLeakIncident"
	TemplateWorkspaceInvite                          Template = "workspaceInvitation"
	TemplateScimUserProvisioned                      Template = "scimUserProvisioned"
	TemplateScimTokenExpired                         Template = "scimTokenExpired"
	TemplateAgentVaultFreeUsageWarning               Template = "agentVaultFreeUsageWarning"
	TemplateAgentVaultFreeUsageLimit                 Template = "agentVaultFreeUsageLimit"
	TemplatePkiExpirationAlert                       Template = "pkiExpirationAlert"
	TemplateIntegrationSyncFailed                    Template = "integrationSyncFailed"
	TemplateExternalImportSuccessful                 Template = "externalImportSuccessful"
	TemplateExternalImportFailed                     Template = "externalImportFailed"
	TemplateExternalImportStarted                    Template = "externalImportStarted"
	TemplateSecretRequestCompleted                   Template = "secretRequestCompleted"
	TemplateProjectAccessRequest                     Template = "projectAccess"
	TemplateOrgAdminProjectDirectAccess              Template = "orgAdminProjectFolderGrantAccess"
	TemplatePamFolderAdminAccess                     Template = "pamFolderAdminAccess"
	TemplateOrgAdminBreakglassAccess                 Template = "orgAdminBreakglassAccess"
	TemplateServiceTokenExpired                      Template = "serviceTokenExpired"
	TemplateSecretScanningV2ScanFailed               Template = "secretScanningV2ScanFailed"
	TemplateSecretScanningV2SecretsDetected          Template = "secretScanningV2SecretsDetected"
	TemplateAccountDeletionConfirmation              Template = "accountDeletionConfirmation"
	TemplateHealthAlert                              Template = "healthAlert"
	TemplateDynamicSecretLeaseRevocationFailed       Template = "dynamicSecretLeaseRevocationFailed"
	TemplateCredentialRotationFailed                 Template = "credentialRotationFailed"
	TemplateAuditLogMigrationAlert                   Template = "auditLogMigrationAlert"
	TemplateAuditReport                              Template = "auditReport"
	TemplateAlertNotification                        Template = "alertNotification"
)

//go:embed templates/*.html
var templateFiles embed.FS

var loadTemplates = sync.OnceValues(func() (map[Template]*template.Template, error) {
	layout, err := template.New("layout.html").Funcs(templateFuncs).ParseFS(templateFiles, "templates/layout.html")
	if err != nil {
		return nil, fmt.Errorf("mail: parse layout: %w", err)
	}
	entries, err := templateFiles.ReadDir("templates")
	if err != nil {
		return nil, fmt.Errorf("mail: list templates: %w", err)
	}
	templates := map[Template]*template.Template{}
	for _, entry := range entries {
		name := strings.TrimSuffix(entry.Name(), ".html")
		if name == "layout" {
			continue
		}
		page, err := layout.Clone()
		if err != nil {
			return nil, fmt.Errorf("mail: clone layout: %w", err)
		}
		if _, err := page.ParseFS(templateFiles, "templates/"+entry.Name()); err != nil {
			return nil, fmt.Errorf("mail: parse template %s: %w", name, err)
		}
		templates[Template(name)] = page
	}
	return templates, nil
})

// Render returns the HTML of an email. substitutions is a map or a struct with json tags holding the
// template's variables; isCloud and siteUrl are added to it.
func Render(name Template, substitutions any, isCloud bool, siteURL string) (string, error) {
	templates, err := loadTemplates()
	if err != nil {
		return "", err
	}
	page, ok := templates[name]
	if !ok {
		return "", fmt.Errorf("Email template %s not found", name) //nolint:staticcheck // message of the TS backend
	}
	data, err := templateData(substitutions)
	if err != nil {
		return "", fmt.Errorf("mail: substitutions of %s: %w", name, err)
	}
	data["isCloud"] = isCloud
	data["siteUrl"] = siteURL

	var out bytes.Buffer
	if err := page.ExecuteTemplate(&out, "layout.html", data); err != nil {
		return "", fmt.Errorf("mail: render %s: %w", name, err)
	}
	return out.String(), nil
}

// templateData turns substitutions into the map templates read, through JSON so that structs and
// maps look the same to a template. Whole numbers become ints so templates can compare them with
// integer literals.
func templateData(substitutions any) (map[string]any, error) {
	data := map[string]any{}
	if substitutions == nil {
		return data, nil
	}
	encoded, err := json.Marshal(substitutions)
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal(encoded, &data); err != nil {
		return nil, err
	}
	props, ok := wholeNumbersToInts(data).(map[string]any)
	if !ok {
		return nil, fmt.Errorf("mail: substitutions must be an object")
	}
	return props, nil
}

func wholeNumbersToInts(value any) any {
	switch v := value.(type) {
	case map[string]any:
		for key, item := range v {
			v[key] = wholeNumbersToInts(item)
		}
	case []any:
		for i, item := range v {
			v[i] = wholeNumbersToInts(item)
		}
	case float64:
		if v == math.Trunc(v) && math.Abs(v) < 1<<53 {
			return int(v)
		}
	}
	return value
}

var templateFuncs = template.FuncMap{
	"joinNonEmpty":     joinNonEmpty,
	"join":             join,
	"longDate":         func(value any) string { return formatDate(value, "January 2, 2006", time.Local) },
	"monthDayUTC":      func(value any) string { return formatDate(value, "January 2", time.UTC) },
	"certificateAlert": certificateAlertText,
	// Spec: NATIVE_INTEGRATION_DEPRECATION_DATE in backend/src/services/integration/integration-deprecation-fns.ts.
	"nativeIntegrationDeprecationDate": func() string { return "August 19, 2027" },
	"authMethodName":                   authMethodName,
	"formatInt":                        formatInt,
	"lines":                            func(text string) []string { return lineBreak.Split(text, -1) },
	"severity":                         severityOf,
	"previewPadding":                   func() string { return strings.Repeat("\u00a0\u200c\u200b\u200d\u200e\u200f\ufeff", 100) },
}

var lineBreak = regexp.MustCompile(`\r?\n`)

// joinNonEmpty is [a, b].filter(Boolean).join(sep).
func joinNonEmpty(sep string, parts ...any) string {
	kept := []string{}
	for _, part := range parts {
		if text, ok := part.(string); ok && text != "" {
			kept = append(kept, text)
		}
	}
	return strings.Join(kept, sep)
}

func join(list any, sep string) string {
	items, _ := list.([]any) //nolint:errcheck // anything but a list joins to ""
	parts := make([]string, len(items))
	for i, item := range items {
		parts[i] = fmt.Sprint(item)
	}
	return strings.Join(parts, sep)
}

// formatDate formats an ISO timestamp the way toLocaleDateString("en-US", ...) does in the TS templates.
func formatDate(value any, layout string, zone *time.Location) string {
	text, _ := value.(string) //nolint:errcheck // a missing or non-string value renders as ""
	for _, format := range []string{time.RFC3339Nano, "2006-01-02T15:04:05", "2006-01-02"} {
		if parsed, err := time.Parse(format, text); err == nil {
			return parsed.In(zone).Format(layout)
		}
	}
	return text
}

// authMethodName turns "oidc-sso" into "OIDC SSO" and "github" into "Github".
func authMethodName(method string) string {
	words := strings.Split(method, "-")
	for i, word := range words {
		switch upper := strings.ToUpper(word); upper {
		case "SAML", "LDAP", "OIDC", "SSO":
			words[i] = upper
		default:
			if word != "" {
				words[i] = strings.ToUpper(word[:1]) + word[1:]
			}
		}
	}
	return strings.Join(words, " ")
}

// formatInt groups thousands with commas, like Number.toLocaleString() in the en-US locale.
func formatInt(value any) string {
	number, ok := value.(int)
	if !ok {
		return fmt.Sprint(value)
	}
	digits := strconv.Itoa(number)
	sign := ""
	if number < 0 {
		sign, digits = "-", digits[1:]
	}
	for i := len(digits) - 3; i > 0; i -= 3 {
		digits = digits[:i] + "," + digits[i:]
	}
	return sign + digits
}

// severityStyle is the badge shown at the top of an alert notification.
type severityStyle struct {
	Label, Color, Background, Border string
}

var severityStyles = map[string]severityStyle{
	"critical": {Label: "Critical", Color: "#b42318", Background: "#fef3f2", Border: "#fda29b"},
	"error":    {Label: "Error", Color: "#b93815", Background: "#fef6ee", Border: "#f9b98a"},
	"warning":  {Label: "Warning", Color: "#b54708", Background: "#fffaeb", Border: "#fedf89"},
	"info":     {Label: "Info", Color: "#175cd3", Background: "#eff8ff", Border: "#b2ddff"},
}

func severityOf(name any) severityStyle {
	text, _ := name.(string) //nolint:errcheck // a missing or non-string value renders as ""
	if style, ok := severityStyles[text]; ok {
		return style
	}
	return severityStyles["info"]
}

// certificateAlertWording is the text of a certificate alert email, which depends on the event and on
// how many certificates it lists.
type certificateAlertWording struct {
	Title, Message, ListHeading string
}

func certificateAlertText(data map[string]any) certificateAlertWording {
	event, _ := data["eventLabel"].(string) //nolint:errcheck // a missing or non-string value renders as ""
	if event == "" {
		event = "Expiration"
	}
	alertName, _ := data["alertName"].(string) //nolint:errcheck // a missing or non-string value renders as ""
	items, _ := data["items"].([]any)          //nolint:errcheck // a missing list counts as no certificates
	noun := "certificates"
	if len(items) == 1 {
		noun = "certificate"
	}

	if event == "Expiration" {
		count := strconv.Itoa(len(items))
		if len(items) == 1 {
			count = "one"
		}
		days := fmt.Sprint(data["alertBeforeDays"]) + " days"
		if data["alertBeforeDays"] == 1 {
			days = "1 day"
		}
		return certificateAlertWording{
			Title:       "Certificate Expiration Notice",
			Message:     fmt.Sprintf("Alert %s: You have %s %s expiring within %s.", alertName, count, noun, days),
			ListHeading: "Expiring certificates:",
		}
	}

	verb, heading := "", "Certificates:"
	switch event {
	case "Issuance":
		verb, heading = "been issued", "Issued certificates:"
	case "Renewal":
		verb, heading = "been renewed", "Renewed certificates:"
	case "Revocation":
		verb, heading = "been revoked", "Revoked certificates:"
	}
	count, have := strconv.Itoa(len(items)), "have"
	if len(items) == 1 {
		count, have = "A", "has"
	}
	return certificateAlertWording{
		Title:       "Certificate " + event + " Notice",
		Message:     fmt.Sprintf("Alert %s: %s %s %s %s.", alertName, count, noun, have, verb),
		ListHeading: heading,
	}
}
