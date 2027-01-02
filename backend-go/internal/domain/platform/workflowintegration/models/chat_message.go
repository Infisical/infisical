package models

type SlackMessage struct {
	Text        string
	Blocks      []any
	Attachments []any
}

type ChatPostRefusal struct {
	Failure       ChatPostFailure
	ProviderError string
}

type ChatMessage struct {
	provider Provider
	slack    *SlackMessage
	card     map[string]any
}

func NewSlackMessage(message SlackMessage) ChatMessage {
	return ChatMessage{provider: ProviderSlack, slack: &message}
}

func NewMicrosoftTeamsMessage(card map[string]any) ChatMessage {
	return ChatMessage{provider: ProviderMicrosoftTeams, card: card}
}

func (m ChatMessage) Provider() Provider { return m.provider }

func (m ChatMessage) Slack() (SlackMessage, bool) {
	if m.slack == nil {
		return SlackMessage{}, false
	}
	return *m.slack, true
}

func (m ChatMessage) AdaptiveCard() map[string]any { return m.card }
