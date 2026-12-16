import { EntityNotFoundError, StateConflictError } from "@app/domains/lib/errors";

// A save is refused when its row moved past the version the request read: writing it would undo the other change.
export const staleSaveError = (subject: string) =>
  new StateConflictError({
    message: `${subject} was changed by another request while this one was in progress. Try again.`
  });

// A save is refused when another request deleted its row after this one read it, the same 404 a later read gives.
export const goneSaveError = (subject: string) =>
  new EntityNotFoundError({
    message: `${subject} was deleted by another request while this one was in progress.`
  });

// A save needs the version a read returned; a model that was never stored has none to save over.
export const unreadSaveError = (subject: string) => new Error(`${subject} was saved without being read from its store`);
