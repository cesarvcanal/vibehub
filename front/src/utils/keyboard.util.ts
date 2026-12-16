export const keyboardUtils = {
  isPasteShortcut(event: KeyboardEvent): boolean {
    const isV = event.key === "v" || event.key === "V";
    return isV && event.ctrlKey && !event.metaKey && !event.altKey;
  },
};
