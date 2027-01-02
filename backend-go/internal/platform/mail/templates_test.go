package mail

import (
	"encoding/json"
	"html"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

var (
	commentTag   = regexp.MustCompile(`(?s)<!--.*?-->`)
	headTag      = regexp.MustCompile(`(?s)<head.*?</head>`)
	invisible    = regexp.MustCompile("[\u00a0\u200c\u200b\u200d\u200e\u200f\ufeff]")
	inlineTag    = regexp.MustCompile(`</?(a|strong|span|em|b|i|u|code)\b[^>]*>`)
	anyTag       = regexp.MustCompile(`<[^>]*>`)
	whitespace   = regexp.MustCompile(`\s+`)
	leftoverCode = regexp.MustCompile(`JS\[|JS:|<no value>|%!`)
)

// visibleText is what a reader sees: inline tags vanish, block tags separate words.
func visibleText(page string) string {
	page = commentTag.ReplaceAllString(page, "")
	page = headTag.ReplaceAllString(page, "")
	page = invisible.ReplaceAllString(page, "")
	page = inlineTag.ReplaceAllString(page, "")
	page = anyTag.ReplaceAllString(page, " ")
	return strings.TrimSpace(whitespace.ReplaceAllString(html.UnescapeString(page), " "))
}

// The fixtures in testdata are the react-email templates of the TS backend rendered with their
// PreviewProps: <template>.json holds the props, <template>.cloud.txt and .self.txt the visible text
// with isCloud true and false.
func TestRender_MatchesTheTypeScriptTemplates(t *testing.T) {
	fixtures, err := filepath.Glob("testdata/*.json")
	if err != nil || len(fixtures) == 0 {
		t.Fatalf("no fixtures: %v", err)
	}
	templates, err := loadTemplates()
	if err != nil {
		t.Fatal(err)
	}
	if len(templates) != len(fixtures) {
		t.Fatalf("%d templates but %d fixtures", len(templates), len(fixtures))
	}
	for _, fixture := range fixtures {
		name := strings.TrimSuffix(filepath.Base(fixture), ".json")
		for variant, isCloud := range map[string]bool{"cloud": true, "self": false} {
			t.Run(name+"/"+variant, func(t *testing.T) {
				var props map[string]any
				readJSON(t, fixture, &props)
				want, err := os.ReadFile(filepath.Join("testdata", name+"."+variant+".txt"))
				if err != nil {
					t.Fatal(err)
				}
				siteURL, _ := props["siteUrl"].(string)
				page, err := Render(Template(name), props, isCloud, siteURL)
				if err != nil {
					t.Fatal(err)
				}
				if leftoverCode.MatchString(page) {
					t.Fatalf("unrendered expression in output: %s", leftoverCode.FindString(page))
				}
				if got := visibleText(page); got != strings.TrimSpace(string(want)) {
					t.Fatalf("text differs\n got: %s\nwant: %s", got, want)
				}
			})
		}
	}
}

func TestRender_UnknownTemplate(t *testing.T) {
	_, err := Render("nope", nil, false, "")
	if err == nil || err.Error() != "Email template nope not found" {
		t.Fatalf("got %v", err)
	}
}

func readJSON(t *testing.T, path string, into any) {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, into); err != nil {
		t.Fatal(err)
	}
}
