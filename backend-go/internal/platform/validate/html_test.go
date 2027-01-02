package validate

import (
	"testing"

	"github.com/stretchr/testify/assert"
)

func TestIsSanitizedHTML(t *testing.T) {
	for _, safe := range []string{
		"", "Plain consent text", "It's <b>bold</b> and <a href=\"https://example.com\">a link</a>",
		"<p class=\"x\">one</p><br><img src=\"https://example.com/a.png\">", "a &amp; b",
	} {
		assert.True(t, IsSanitizedHTML(safe), safe)
	}
	for _, unsafe := range []string{
		"<script>alert(1)</script>", "<img src=x onerror=alert(1)>", "<a href=\"javascript:alert(1)\">x</a>",
		"<iframe src=\"https://example.com\"></iframe>", "a & b", "<b>unclosed", "<B>upper</B>", "<br/>",
	} {
		assert.False(t, IsSanitizedHTML(unsafe), unsafe)
	}
}
