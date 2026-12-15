import { RuleViolationError } from "@app/domains/lib/errors";

// What a JSON document costs to parse is set by how many objects and arrays it holds, not by its size: `{}` is three
// bytes in the file and tens in memory. Plans and states hold one per 60 bytes or more, so a document denser than one
// per 16 bytes was not written by an engine, and refusing it before JSON.parse keeps any accepted document's parsed
// size within a few times its byte size. Brackets inside strings are counted too, which only overestimates.
const MIN_BYTES_PER_CONTAINER = 16;
const CONTAINERS_ALWAYS_ALLOWED = 65_536;
const OPEN_BRACE = 0x7b;
const OPEN_BRACKET = 0x5b;

export const assertEngineDocumentDensity = (raw: Buffer, documentName: string): void => {
  const allowed = CONTAINERS_ALWAYS_ALLOWED + raw.length / MIN_BYTES_PER_CONTAINER;
  let containers = 0;
  for (let index = 0; index < raw.length; index += 1) {
    const byte = raw[index];
    if (byte === OPEN_BRACE || byte === OPEN_BRACKET) {
      containers += 1;
      if (containers > allowed) {
        throw new RuleViolationError({
          message: `The ${documentName} holds far more objects and arrays than a Terraform or OpenTofu ${documentName} of its size, so it was refused`
        });
      }
    }
  }
};
