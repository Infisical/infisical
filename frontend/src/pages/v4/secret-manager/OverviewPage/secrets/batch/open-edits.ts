import { createContext, useContext, useEffect, useMemo, useRef } from "react";

type OpenEdit = { settle?: () => Promise<boolean> };

/** Tracks typed values that no draft holds yet, such as a cell that still has focus. */
export const OpenEditsContext = createContext<Set<OpenEdit> | undefined>(undefined);

export const useOpenEdits = () => useMemo(() => new Set<OpenEdit>(), []);

export const hasUnsettledEdit = async (edits: ReadonlySet<OpenEdit>) => {
  const settled = await Promise.all([...edits].map((edit) => edit.settle?.() ?? false));
  return settled.includes(false);
};

export const useOpenEdit = (dirty: boolean, settle?: () => Promise<boolean>) => {
  const edits = useContext(OpenEditsContext);
  const latest = useRef(settle);
  useEffect(() => {
    latest.current = settle;
  });
  useEffect(() => {
    if (!edits || !dirty) return undefined;
    const edit: OpenEdit = { settle: async () => (await latest.current?.()) ?? false };
    edits.add(edit);
    return () => {
      edits.delete(edit);
    };
  }, [edits, dirty]);
};
