// A public client's client_id is the URL of its own metadata document, so its name is self-reported.
export const isPublicOauthClientId = (clientId: string) => URL.canParse(clientId);
