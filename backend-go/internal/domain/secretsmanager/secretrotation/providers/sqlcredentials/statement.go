package sqlcredentials

import (
	"regexp"
	"strings"
)

var expression = regexp.MustCompile(`\{\{\s*(username|password|database)\s*\}\}`)

// handlebarsEscaper matches the HTML escaping Handlebars applies to {{value}} in the TS backend, so a
// custom rotation statement renders byte for byte the same.
var handlebarsEscaper = strings.NewReplacer(
	"&", "&amp;", "<", "&lt;", ">", "&gt;", `"`, "&quot;", "'", "&#x27;", "`", "&#x60;", "=", "&#x3D;",
)

// RenderStatement fills a user-provided rotation statement, whose expressions the API validated.
func RenderStatement(statement string, values map[string]string) string {
	return expression.ReplaceAllStringFunc(statement, func(match string) string {
		name := expression.FindStringSubmatch(match)[1]
		return handlebarsEscaper.Replace(values[name])
	})
}
