import { normalise } from "./utils";

/** أحمد and احمد, مى and مي, ة and ه are typed interchangeably. */
export function foldArabic(value: unknown): string {
  return normalise(value).replace(/[أإآ]/g, "ا").replace(/ى/g, "ي").replace(/ة/g, "ه");
}

/** "E 2", "e2" and "E2" are the same level, so a level word is glued to its number before comparing. */
function searchText(value: unknown): string {
  return foldArabic(value).replace(/[·–—,]/g, " ").replace(/\b(pre|e|inter|upper|advanced)\s+(\d)/g, "$1$2").replace(/\s+/g, " ").trim();
}

/**
 * Every typed word must be found, in any order ("ahmed pre3", "inter 1 december").
 * Short words must start a word, otherwise "e1" would also find "Pre 1".
 */
export function matchesSearchWords(haystack: string, query: string): boolean {
  const typed = searchText(query);
  if (!typed) return true;
  const words = searchText(haystack).split(" ");
  return typed.split(" ").every((token) => words.some((word) => word.startsWith(token) || token.length >= 3 && word.includes(token)));
}
