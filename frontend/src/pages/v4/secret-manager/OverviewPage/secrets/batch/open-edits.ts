import { createContext, useContext, useEffect, useMemo, useRef } from "react";

type OpenEdit = {
  settle?: () => Promise<boolean>;
  discard?: () => void;
  survivesEnvironmentSwitch?: boolean;
};

/** Tracks typed values that no draft holds yet, such as a cell that still has focus. */
export const OpenEditsContext = createContext<Set<OpenEdit> | undefined>(undefined);

export const useOpenEdits = () => useMemo(() => new Set<OpenEdit>(), []);

export const hasUnsettledEdit = async (
  edits: ReadonlySet<OpenEdit>,
  { switchingEnvironment = false } = {}
) => {
  const settled = await Promise.all(
    [...edits].map((edit) =>
      switchingEnvironment && edit.survivesEnvironmentSwitch ? true : (edit.settle?.() ?? false)
    )
  );
  return settled.includes(false);
};

export const useOpenEdit = (
  dirty: boolean,
  { settle, discard, survivesEnvironmentSwitch }: OpenEdit = {}
) => {
  const edits = useContext(OpenEditsContext);
  const latest = useRef({ settle, discard });
  useEffect(() => {
    latest.current = { settle, discard };
  });
  useEffect(() => {
    if (!edits || !dirty) return undefined;
    const edit: OpenEdit = {
      settle: async () => (await latest.current.settle?.()) ?? false,
      discard: () => latest.current.discard?.(),
      survivesEnvironmentSwitch
    };
    edits.add(edit);
    return () => {
      edits.delete(edit);
    };
  }, [edits, dirty, survivesEnvironmentSwitch]);
};
