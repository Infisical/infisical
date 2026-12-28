export type TPermissionRequestEntry = {
  action: string;
  subject: string;
  scope?: "org" | "project";
  verbatim?: boolean;
};

const MINOR_WORDS = new Set(["a", "an", "and", "for", "in", "of", "on", "or", "the", "to", "with"]);
const SCOPE_NAMES = { org: "Organization", project: "Project" } as const;

const titleCase = (value: string) =>
  value
    .split(" ")
    .map((word, index) =>
      /^[a-z]/.test(word) && (index === 0 || !MINOR_WORDS.has(word))
        ? word.charAt(0).toUpperCase() + word.slice(1)
        : word
    )
    .join(" ");

const lowerCase = (value: string) =>
  value
    .replace(/^(.+) \(([^()]+)\)$/, "$2 $1")
    .split(" ")
    .map((word) => (/^[A-Z][a-z]*$/.test(word) ? word.toLowerCase() : word))
    .join(" ");

const subjectOf = ({ subject, scope, verbatim }: TPermissionRequestEntry) => {
  if (verbatim) return subject;
  const title = titleCase(subject);
  if (!scope) return title;
  const scopeName = SCOPE_NAMES[scope];
  return title.startsWith(scopeName) ? title : `${scopeName} ${title}`;
};

export const formatPermissionRequest = (entries: readonly TPermissionRequestEntry[]) => {
  const actionsBySubject = new Map<string, string[]>();
  entries.forEach((entry) => {
    const subject = subjectOf(entry);
    const actions = actionsBySubject.get(subject) ?? [];
    const action = lowerCase(entry.action);
    if (!actions.includes(action)) actions.push(action);
    actionsBySubject.set(subject, actions);
  });
  const permissions = [...actionsBySubject]
    .map(([subject, actions]) => `${subject} (${actions.join(", ")})`)
    .join(", ");
  return `Hi! I need access to the following permissions: ${permissions}`;
};
