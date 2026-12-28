export const initializePlatform = () => {
  const isIos =
    /iPad|iPhone|iPod/.test(navigator?.userAgent ?? "") ||
    (!!navigator?.userAgent?.includes("Macintosh") && (navigator?.maxTouchPoints ?? 0) > 1);

  if (!isIos) return;

  // iOS Safari zooms into any focused field below 16px. maximum-scale stops that auto-zoom,
  // and iOS still allows pinch-to-zoom because it ignores this setting for user gestures.
  document
    .querySelector('meta[name="viewport"]')
    ?.setAttribute("content", "width=device-width, initial-scale=1.0, maximum-scale=1.0");
};
