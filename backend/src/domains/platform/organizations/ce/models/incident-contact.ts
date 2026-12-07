import { TIncidentContacts } from "@app/db/schemas";

// No rules of its own: the service checks the email isn't listed twice.
export type TIncidentContact = TIncidentContacts;
