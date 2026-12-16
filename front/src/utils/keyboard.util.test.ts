import { describe, expect, it } from "vitest";
import { keyboardUtils } from "@/utils/keyboard.util";

describe("keyboardUtils.isPasteShortcut", () => {
  it.each([
    ["Ctrl+V", { key: "v", ctrlKey: true }, true],
    ["Ctrl+Shift+V", { key: "V", ctrlKey: true, shiftKey: true }, true],
    ["Cmd+V, que o navegador já cola sozinho", { key: "v", metaKey: true }, false],
    ["Ctrl+Alt+V, o AltGr do Windows", { key: "v", ctrlKey: true, altKey: true }, false],
    ["V sem modificador", { key: "v" }, false],
    ["Ctrl+C", { key: "c", ctrlKey: true }, false],
  ])("%s", (_label, keys, expected) => {
    expect(keyboardUtils.isPasteShortcut(new KeyboardEvent("keydown", keys))).toBe(expected);
  });
});
