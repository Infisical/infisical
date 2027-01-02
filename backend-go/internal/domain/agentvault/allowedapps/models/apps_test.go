package models_test

import (
	"reflect"
	"testing"

	"github.com/infisical/api/internal/domain/agentvault/allowedapps/models"
)

const (
	claude  = "https://claude.ai/oauth/mcp-oauth-client-metadata"
	chatgpt = "https://chatgpt.com/oauth/abc/client.json"
	codex   = "https://chatgpt.com/oauth/codex/client.json"
	vscode  = "https://vscode.dev/oauth/client-metadata.json"
	unknown = "https://mybot.dev/client.json"
	orgApp  = "6f9619ff-8b86-4d01-b42d-00cf4fc964ff"
)

var allKnown = map[string]bool{"claude": true, "claude-code": true, "chatgpt": true, "codex": true, "vscode": true}

func with(m map[string]bool, key string, value bool) map[string]bool {
	out := map[string]bool{}
	for k, v := range m {
		out[k] = v
	}
	out[key] = value
	return out
}

func boolPtr(b bool) *bool { return &b }

func TestNoSavedConfig(t *testing.T) {
	var none *models.Config
	for _, id := range []string{claude, chatgpt, unknown, orgApp} {
		if !none.Allows(id) {
			t.Errorf("%s refused", id)
		}
	}
	resolved := none.Resolve()
	want := []models.AppSwitch{{App: "claude", Allowed: true}, {App: "claude-code", Allowed: true}, {App: "chatgpt", Allowed: true}, {App: "codex", Allowed: true}, {App: "vscode", Allowed: true}}
	if !reflect.DeepEqual(resolved.Apps, want) || !resolved.AllowOtherApps {
		t.Fatalf("resolved = %+v", resolved)
	}
}

func TestFirstSave(t *testing.T) {
	config := models.NewConfig(models.Patch{Apps: map[models.KnownApp]bool{models.AppChatGPT: false}})
	if !reflect.DeepEqual(config.Apps(), with(allKnown, "chatgpt", false)) || !config.AllowOtherApps() {
		t.Fatalf("config = %+v", config)
	}
	othersOff := models.NewConfig(models.Patch{AllowOtherApps: boolPtr(false)})
	if !reflect.DeepEqual(othersOff.Apps(), allKnown) || !othersOff.Allows(claude) || othersOff.Allows(unknown) || othersOff.Allows(orgApp) {
		t.Fatal("turning off other apps changed a recognized app")
	}
}

func TestLaterSaves(t *testing.T) {
	config := models.NewConfig(models.Patch{}).Apply(models.Patch{Apps: map[models.KnownApp]bool{models.AppCodex: false}})
	if !reflect.DeepEqual(config.Apps(), with(allKnown, "codex", false)) {
		t.Fatalf("apps = %v", config.Apps())
	}
	if config.Allows(codex) || !config.Allows(chatgpt) {
		t.Fatal("Codex off must leave ChatGPT on")
	}
}

func TestChanges(t *testing.T) {
	config := models.NewConfig(models.Patch{}).Apply(models.Patch{Apps: map[models.KnownApp]bool{models.AppCodex: false}})
	got := models.Changes(config, models.Patch{Apps: map[models.KnownApp]bool{models.AppClaude: true, models.AppCodex: true}, AllowOtherApps: boolPtr(true)})
	if !reflect.DeepEqual(got, models.Patch{Apps: map[models.KnownApp]bool{models.AppCodex: true}}) {
		t.Fatalf("changes = %+v", got)
	}
	if got := models.Changes(nil, models.Patch{Apps: map[models.KnownApp]bool{models.AppChatGPT: true}, AllowOtherApps: boolPtr(true)}); !got.Empty() {
		t.Fatalf("re-sent values changed %+v", got)
	}
	if got := models.Changes(nil, models.Patch{AllowOtherApps: boolPtr(false)}); got.AllowOtherApps == nil || *got.AllowOtherApps || got.Apps != nil {
		t.Fatalf("changes = %+v", got)
	}
}

func TestAppRecognizedLater(t *testing.T) {
	withoutVSCode := map[string]any{}
	for k, v := range allKnown {
		if k != "vscode" {
			withoutVSCode[k] = v
		}
	}
	saved := models.RestoreConfig(withoutVSCode, true)
	if !saved.Allows(vscode) {
		t.Fatal("VS Code should follow other apps")
	}
	othersOff := saved.Apply(models.Patch{AllowOtherApps: boolPtr(false)})
	if othersOff.Allows(vscode) || othersOff.Resolve().Apps[4] != (models.AppSwitch{App: models.AppVSCode, Allowed: false}) {
		t.Fatal("VS Code should be off with other apps")
	}
	if _, ok := saved.Apply(models.Patch{Apps: map[models.KnownApp]bool{models.AppClaude: false}}).Apps()["vscode"]; ok {
		t.Fatal("another app's save added a key for VS Code")
	}
	own := saved.Apply(models.Patch{Apps: map[models.KnownApp]bool{models.AppVSCode: true}}).Apply(models.Patch{AllowOtherApps: boolPtr(false)})
	if !own.Allows(vscode) {
		t.Fatal("VS Code's own switch should win")
	}
}

func TestStoredRow(t *testing.T) {
	config := models.RestoreConfig(map[string]any{"claude": "no", "chatgpt": false, "codex": nil}, false)
	if !reflect.DeepEqual(config.Apps(), map[string]bool{"chatgpt": false}) || config.Allows(claude) {
		t.Fatalf("apps = %v", config.Apps())
	}
	copilot := models.RestoreConfig(map[string]any{"claude": true, "copilot": false}, true)
	for _, s := range copilot.Resolve().Apps {
		if s.App == "copilot" {
			t.Fatal("unknown key listed")
		}
	}
	if allowed, ok := copilot.Apply(models.Patch{Apps: map[models.KnownApp]bool{models.AppClaude: false}}).Apps()["copilot"]; !ok || allowed {
		t.Fatal("unknown key dropped by a save")
	}
}

func TestMessages(t *testing.T) {
	host := "mybot.dev"
	cases := map[string]string{
		models.NotAllowedMessage("Acme", codex, "ChatGPT", nil):   "Project Acme doesn't allow Codex. Ask a project admin if you need it.",
		models.NoLongerAllowedMessage(codex):                      "Codex isn't allowed in this project anymore.",
		models.NotAllowedMessage("Acme", unknown, "MyBot", &host): "Project Acme doesn't allow apps Infisical doesn't recognize, such as MyBot (mybot.dev). Ask a project admin if you need it.",
		models.NotAllowedMessage("Acme", orgApp, "Internal", nil): "Project Acme doesn't allow apps Infisical doesn't recognize, such as Internal. Ask a project admin if you need it.",
		models.NoLongerAllowedMessage(unknown):                    "This app isn't allowed in this project anymore.",
	}
	for got, want := range cases {
		if got != want {
			t.Errorf("got %q, want %q", got, want)
		}
	}
}
