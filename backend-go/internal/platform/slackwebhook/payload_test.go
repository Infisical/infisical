package slackwebhook_test

import (
	"encoding/json"
	"testing"

	"github.com/infisical/api/internal/platform/slackwebhook"
)

func TestPayload_SerializesAsBlockKit(t *testing.T) {
	payload := slackwebhook.Payload{
		Text: "fallback",
		Blocks: []slackwebhook.Block{
			slackwebhook.Header("Title"),
			slackwebhook.Section("*body*"),
			slackwebhook.FieldsSection("*a*", "*b*"),
			slackwebhook.Context("note"),
			slackwebhook.Divider(),
			slackwebhook.Actions("decision", slackwebhook.Button{Text: "Open", URL: "https://app.test"},
				slackwebhook.Button{Text: "Approve", ActionID: "approve", Value: "v", Style: slackwebhook.ButtonPrimary}),
		},
	}

	got, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}

	want := `{"text":"fallback","blocks":[` +
		`{"type":"header","text":{"type":"plain_text","text":"Title","emoji":true}},` +
		`{"type":"section","text":{"type":"mrkdwn","text":"*body*"}},` +
		`{"type":"section","fields":[{"type":"mrkdwn","text":"*a*"},{"type":"mrkdwn","text":"*b*"}]},` +
		`{"type":"context","elements":[{"type":"mrkdwn","text":"note"}]},` +
		`{"type":"divider"},` +
		`{"type":"actions","block_id":"decision","elements":[` +
		`{"type":"button","text":{"type":"plain_text","text":"Open","emoji":true},"url":"https://app.test"},` +
		`{"type":"button","text":{"type":"plain_text","text":"Approve","emoji":true},"style":"primary","action_id":"approve","value":"v"}]}]}`
	if string(got) != want {
		t.Fatalf("got  %s\nwant %s", got, want)
	}
}
