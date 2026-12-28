export const copyToClipboard = async (text: string, trigger?: HTMLElement | null) => {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Fall back to the legacy API when Clipboard API access is unavailable.
    }
  }

  if (
    typeof document === "undefined" ||
    !document.createElement ||
    !document.body ||
    !document.execCommand
  ) {
    throw new Error("Clipboard access is unavailable");
  }

  const previousFocus =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const textArea = document.createElement("textarea");
  textArea.value = text;
  textArea.setAttribute("readonly", "true");
  textArea.setAttribute("aria-hidden", "true");
  textArea.tabIndex = -1;
  textArea.style.position = "fixed";
  textArea.style.top = "0";
  textArea.style.left = "0";
  textArea.style.opacity = "0";
  textArea.style.pointerEvents = "none";
  // Inside a modal dialog the focus trap pulls focus back from anything outside it, so the textarea
  // has to live next to the trigger for focus() and select() to give execCommand the right selection.
  // Without a trigger, the focused element stands in for it: a focus trap keeps focus inside itself.
  // A trigger that left the page while the caller awaited (a menu item whose menu closed) is skipped.
  const anchor = [trigger, previousFocus].find(
    (element) => element?.isConnected && element !== document.body
  );
  (anchor?.parentElement ?? document.body).appendChild(textArea);

  let copied = false;
  const needsExplicitWrite = !text || textArea.value !== text || text.includes("\0");
  let wrotePayload = false;
  const onCopy = (event: ClipboardEvent) => {
    event.preventDefault();
    if (!event.clipboardData) return;
    event.clipboardData.setData("text/plain", text);
    wrotePayload = true;
  };
  try {
    textArea.focus({ preventScroll: true });
    textArea.select();
    if (document.activeElement !== textArea) throw new Error("Clipboard access is unavailable");
    if (needsExplicitWrite) textArea.addEventListener("copy", onCopy);
    copied = document.execCommand("copy");
  } finally {
    textArea.removeEventListener("copy", onCopy);
    textArea.remove();
    previousFocus?.focus({ preventScroll: true });
  }

  if (!copied || (needsExplicitWrite && !wrotePayload)) {
    throw new Error("Clipboard access is unavailable");
  }
};
