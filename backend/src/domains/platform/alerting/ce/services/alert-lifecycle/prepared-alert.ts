// An alert write that passed every check, with its channel configs already encrypted. Its contents belong to
// Alerting: a caller only hands it back to applyPreparedAlert inside its own transaction.
export class PreparedAlert {
  constructor(readonly contents: unknown) {}
}

export type TPreparedAlert = PreparedAlert;
