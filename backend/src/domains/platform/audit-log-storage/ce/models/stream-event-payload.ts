// What a stream delivers: an audit log row, or an event a product sends straight to streams.
export type TStreamEventPayload = Record<string, unknown> & { id: string; createdAt: Date | string };

export type TSessionActivityOption = { includeOutput: boolean };
