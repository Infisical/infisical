package models

const testEventMessage = "This is a test message from Infisical webhooks."

// TestEventFields are what a test delivery reports about the webhook's scope.
type TestEventFields struct {
	ProjectID       string
	ProjectName     string
	Environment     string
	EnvironmentName string
	SecretPath      string
}

type slackField struct {
	Title string `json:"title"`
	Value string `json:"value"`
	Short bool   `json:"short"`
}

type slackAttachment struct {
	Color  string       `json:"color"`
	Fields []slackField `json:"fields"`
}

type slackBody struct {
	Text        string            `json:"text"`
	Attachments []slackAttachment `json:"attachments"`
}

type teamsFact struct {
	Title string `json:"title"`
	Value string `json:"value"`
}

type teamsBlock struct {
	Type   string      `json:"type"`
	Size   string      `json:"size,omitempty"`
	Weight string      `json:"weight,omitempty"`
	Text   string      `json:"text,omitempty"`
	Facts  []teamsFact `json:"facts,omitempty"`
}

type teamsCard struct {
	Type    string       `json:"type"`
	Version string       `json:"version"`
	Body    []teamsBlock `json:"body"`
}

type teamsAttachment struct {
	ContentType string    `json:"contentType"`
	Content     teamsCard `json:"content"`
}

type teamsBody struct {
	Type        string            `json:"type"`
	Attachments []teamsAttachment `json:"attachments"`
}

type testProject struct {
	WorkspaceID     string `json:"workspaceId"`
	ProjectID       string `json:"projectId"`
	ProjectName     string `json:"projectName"`
	Environment     string `json:"environment"`
	EnvironmentName string `json:"environmentName"`
	SecretPath      string `json:"secretPath"`
}

type generalTestBody struct {
	Event   Event       `json:"event"`
	Project testProject `json:"project"`
}

func slackMessage(text string, fields []slackField) slackBody {
	return slackBody{Text: text, Attachments: []slackAttachment{{Color: "#E7F256", Fields: fields}}}
}

func teamsMessage(text string, facts []teamsFact) teamsBody {
	return teamsBody{Type: "message", Attachments: []teamsAttachment{{
		ContentType: "application/vnd.microsoft.card.adaptive",
		Content: teamsCard{Type: "AdaptiveCard", Version: "1.2", Body: []teamsBlock{
			{Type: "TextBlock", Size: "Medium", Weight: "Bolder", Text: text},
			{Type: "FactSet", Facts: facts},
		}},
	}}}
}

// TestEventBody is the body of a test delivery, in the shape the webhook's provider accepts. A Slack
// incoming webhook rejects a body without text.
func (w *Webhook) TestEventBody(f TestEventFields) any {
	switch w.rec.Type {
	case TypeSlack:
		return slackMessage(testEventMessage, []slackField{
			{Title: "Project", Value: f.ProjectName}, {Title: "Environment", Value: f.Environment},
			{Title: "Environment Name", Value: f.EnvironmentName}, {Title: "Secret Path", Value: f.SecretPath},
		})
	case TypeMicrosoftTeams:
		return teamsMessage(testEventMessage, []teamsFact{
			{Title: "Project", Value: f.ProjectName}, {Title: "Environment", Value: f.Environment},
			{Title: "Environment Name", Value: f.EnvironmentName}, {Title: "Secret Path", Value: f.SecretPath},
		})
	case TypeGeneral:
	}
	return generalTestBody{Event: EventTest, Project: testProject{
		WorkspaceID: f.ProjectID, ProjectID: f.ProjectID, ProjectName: f.ProjectName,
		Environment: f.Environment, EnvironmentName: f.EnvironmentName, SecretPath: f.SecretPath,
	}}
}
