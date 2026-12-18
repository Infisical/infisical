import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

const END_SLACK_PX = 24;

const isAtEnd = (element: HTMLElement) =>
  element.scrollHeight - element.scrollTop - element.clientHeight <= END_SLACK_PX;

/**
 * Keeps a scrolling log at its newest line while the reader stays at the end, and leaves it alone once they scroll
 * up. `startAtEnd` is read once: a live log or one that ended in an error opens at its last lines.
 */
export const useFollowLog = <T extends HTMLElement>(
  content: string,
  startAtEnd: boolean,
  // For a component that does not expose its scrolling element: the ref goes on a wrapper, and this finds it.
  scrollerSelector?: string
) => {
  const ref = useRef<T>(null);
  const scroller = useCallback(
    () =>
      scrollerSelector
        ? (ref.current?.querySelector<HTMLElement>(scrollerSelector) ?? null)
        : ref.current,
    [scrollerSelector]
  );
  const [isFollowing, setIsFollowing] = useState(startAtEnd);

  useLayoutEffect(() => {
    const element = scroller();
    if (element && isFollowing) element.scrollTop = element.scrollHeight;
  }, [content, isFollowing, scroller]);

  // A listener, not a prop: a wrapped component may not hand an onScroll down to the element that scrolls.
  useEffect(() => {
    const element = scroller();
    if (!element) return undefined;
    const onScroll = () => setIsFollowing(isAtEnd(element));
    element.addEventListener("scroll", onScroll, { passive: true });
    return () => element.removeEventListener("scroll", onScroll);
  }, [scroller]);

  const jumpToLatest = useCallback(() => setIsFollowing(true), []);

  return { ref, isFollowing, jumpToLatest };
};
