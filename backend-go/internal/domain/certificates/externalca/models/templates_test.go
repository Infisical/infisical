package models

import (
	"reflect"
	"testing"
)

func TestParseAzureADCSTemplates(t *testing.T) {
	page := `<select><option value="">-- Select a template --</option><option value="0">None</option>
<option value="E;User;1;1;41;16;-1509949440;0;">User</option>
<option value="WebServer">Web Server</option></select>
<script>sRealName="CodeSigning";</script>`
	want := []Template{
		{ID: "User", Name: "User", Description: "Certificate template: User"},
		{ID: "Web Server", Name: "Web Server", Description: "Certificate template: Web Server"},
		{ID: "CodeSigning", Name: "CodeSigning", Description: "Certificate template: CodeSigning"},
	}
	if got := ParseAzureADCSTemplates(page); !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v", got)
	}
	if got := ParseAzureADCSTemplates("<html></html>"); !reflect.DeepEqual(got, FallbackAzureADCSTemplates()) {
		t.Fatalf("empty page: got %v", got)
	}
}
