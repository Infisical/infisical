// Package slackwebhook holds the Slack message shape shared by everything that posts to Slack,
// through an incoming webhook or the Slack app.
package slackwebhook

import "time"

// Timeout bounds one post to a Slack incoming webhook.
const Timeout = 7 * time.Second

// Payload is a Slack message: Text is the notification fallback, Blocks the rendered body.
type Payload struct {
	Text        string       `json:"text"`
	Blocks      []Block      `json:"blocks"`
	Attachments []Attachment `json:"attachments,omitempty"`
}

type Attachment struct {
	Color  string  `json:"color"`
	Blocks []Block `json:"blocks"`
}

// Block is one Block Kit block. Which fields are set depends on Type: header and section carry
// Text (or Fields), context and rich_text carry Elements, actions carries Elements of buttons.
type Block struct {
	Type     string    `json:"type"`
	BlockID  string    `json:"block_id,omitempty"`
	Text     *Text     `json:"text,omitempty"`
	Fields   []Text    `json:"fields,omitempty"`
	Elements []Element `json:"elements,omitempty"`
}

// Text is a Block Kit text object; Type is "mrkdwn" or "plain_text".
type Text struct {
	Type  string `json:"type"`
	Text  string `json:"text"`
	Emoji *bool  `json:"emoji,omitempty"`
}

// Element is a child of a context, rich_text or actions block. Text is a plain string for context
// and rich-text leaves and a Text object for buttons, so it is typed any and set by the constructors.
type Element struct {
	Type     string    `json:"type"`
	Text     any       `json:"text,omitempty"`
	Style    any       `json:"style,omitempty"`
	Elements []Element `json:"elements,omitempty"`
	URL      string    `json:"url,omitempty"`
	ActionID string    `json:"action_id,omitempty"`
	Value    string    `json:"value,omitempty"`
}

// TextStyle styles a rich-text leaf.
type TextStyle struct {
	Bold bool `json:"bold,omitempty"`
}

func Header(text string) Block {
	emoji := true
	return Block{Type: "header", Text: &Text{Type: "plain_text", Text: text, Emoji: &emoji}}
}

func Section(markdown string) Block {
	return Block{Type: "section", Text: &Text{Type: "mrkdwn", Text: markdown}}
}

func FieldsSection(markdownFields ...string) Block {
	fields := make([]Text, len(markdownFields))
	for i, field := range markdownFields {
		fields[i] = Text{Type: "mrkdwn", Text: field}
	}
	return Block{Type: "section", Fields: fields}
}

func Context(markdown string) Block {
	return Block{Type: "context", Elements: []Element{{Type: "mrkdwn", Text: markdown}}}
}

func Divider() Block { return Block{Type: "divider"} }

// Button styles accepted by Slack; the empty style is the default grey button.
const (
	ButtonPrimary = "primary"
	ButtonDanger  = "danger"
)

type Button struct {
	Text     string
	URL      string
	ActionID string
	Value    string
	Style    string
}

func Actions(blockID string, buttons ...Button) Block {
	elements := make([]Element, len(buttons))
	for i, button := range buttons {
		emoji := true
		element := Element{
			Type: "button", Text: Text{Type: "plain_text", Text: button.Text, Emoji: &emoji},
			URL: button.URL, ActionID: button.ActionID, Value: button.Value,
		}
		if button.Style != "" {
			element.Style = button.Style
		}
		elements[i] = element
	}
	return Block{Type: "actions", BlockID: blockID, Elements: elements}
}
