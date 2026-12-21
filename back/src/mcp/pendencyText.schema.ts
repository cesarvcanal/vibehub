import { z } from "zod";
import { PENDENCY_OPTION_MAX } from "../services/central/centralPanel.types.js";

const LINE_BREAK_OR_CONTROL = /[\p{Cc}\p{Zl}\p{Zp}]/u;
const RECOMMENDED_MARK = /\((recommended|recomendad[oa])\)/i;

export const singleLine = (maxLength: number) => z.string().trim().min(1).max(maxLength)
  .refine((text) => !LINE_BREAK_OR_CONTROL.test(text), "must be a single line of plain text, with no line break, tab or control character");

export const pendencyOption = singleLine(PENDENCY_OPTION_MAX)
  .refine((option) => !RECOMMENDED_MARK.test(option), "an option must not carry the recommended mark in its text: set recommendFirstOption instead");
