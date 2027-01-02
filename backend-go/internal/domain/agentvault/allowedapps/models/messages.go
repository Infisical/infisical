package models

import "fmt"

// NotAllowedMessage refuses a sign-in. host is nil for an organization's own OAuth application.
func NotAllowedMessage(projectName, clientID, clientName string, host *string) string {
	if app, ok := FindKnownApp(clientID); ok {
		return fmt.Sprintf("Project %s doesn't allow %s. Ask a project admin if you need it.", projectName, app.Name())
	}
	name := clientName
	if host != nil {
		name = fmt.Sprintf("%s (%s)", clientName, *host)
	}
	return fmt.Sprintf("Project %s doesn't allow apps Infisical doesn't recognize, such as %s. Ask a project admin if you need it.", projectName, name)
}

// NoLongerAllowedMessage refuses a refresh after the app was blocked.
func NoLongerAllowedMessage(clientID string) string {
	if app, ok := FindKnownApp(clientID); ok {
		return app.Name() + " isn't allowed in this project anymore."
	}
	return "This app isn't allowed in this project anymore."
}
