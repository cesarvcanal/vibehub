import { describe, expect, it } from "vitest";
import { keyboardUtils } from "@/utils/keyboard.util";

describe("keyboardUtils.isPasteShortcut", () => {
  it.each([
    ["Ctrl+V fora do Mac", { key: "v", ctrlKey: true }, false, true],
    ["Ctrl+Shift+V fora do Mac", { key: "V", ctrlKey: true, shiftKey: true }, false, true],
    ["Ctrl+V no Mac, que o navegador não cola e o programa do terminal usa", { key: "v", ctrlKey: true }, true, false],
    ["Cmd+V, que o navegador já cola sozinho", { key: "v", metaKey: true }, false, false],
    ["Ctrl+Alt+V, o AltGr do Windows", { key: "v", ctrlKey: true, altKey: true }, false, false],
    ["V sem modificador", { key: "v" }, false, false],
    ["Ctrl+C", { key: "c", ctrlKey: true }, false, false],
  ])("%s", (_label, keys, isMac, expected) => {
    expect(keyboardUtils.isPasteShortcut(new KeyboardEvent("keydown", keys), isMac)).toBe(expected);
  });
});

describe("keyboardUtils.isMacPlatform", () => {
  it.each([
    ["MacIntel", true],
    ["macOS", true],
    ["Win32", false],
    ["Linux x86_64", false],
  ])("%s", (platform, expected) => {
    expect(keyboardUtils.isMacPlatform(platform)).toBe(expected);
  });
});
