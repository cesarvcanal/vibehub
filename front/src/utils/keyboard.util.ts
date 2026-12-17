export const keyboardUtils = {
  isMacPlatform(platform: string): boolean {
    return /mac/i.test(platform);
  },

  isPasteShortcut(event: KeyboardEvent, isMac: boolean): boolean {
    const isV = event.key === "v" || event.key === "V";
    return !isMac && isV && event.ctrlKey && !event.metaKey && !event.altKey;
  },
};
