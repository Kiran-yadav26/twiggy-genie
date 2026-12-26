/**
 * Restrictions read from the user's own words by code, so they hold even if the model ignores them.
 * Only user messages are parsed, never tool results.
 */
import type { Allergen, Diet } from "../domain/types.js";
import { normalize } from "./text.js";

const WORDS: [RegExp, Allergen[]][] = [
  [/^(peanuts?|groundnuts?|moongphali)$/, ["peanut"]],
  [/^(tree[ _-]?nuts?|cashews?|almonds?|kaju|badam|walnuts?|pista)$/, ["tree_nut"]],
  [/^(nuts?)$/, ["peanut", "tree_nut"]],
  [/^(dairy|milk|lactose)$/, ["dairy"]],
  [/^(gluten|wheat)$/, ["gluten"]],
  [/^(eggs?|anda)$/, ["egg"]],
  [/^(soy|soya)$/, ["soy"]],
  [/^(shellfish|prawns?|shrimps?|crabs?|seafood)$/, ["shellfish"]],
];
const WORD = "(tree[ _-]?nuts?|peanuts?|groundnuts?|moongphali|cashews?|almonds?|kaju|badam|walnuts?|pista|nuts?|dairy|milk|lactose|gluten|wheat|eggs?|anda|soya?|shellfish|prawns?|shrimps?|crabs?|seafood)";
const LIST = `${WORD}(?:\\s*(?:,|and|or|&|aur)\\s*${WORD})*`;
const PHRASES = [
  new RegExp(`\\b(?:no|without|avoid|bina|allergic to|allergy to|bagair|can't (?:eat|have)|cannot (?:eat|have)|don't add)\\s+(?:any\\s+)?(${LIST})`, "gi"),
  new RegExp(`\\b(${LIST})[\\s-]*(?:free|allergy|allergic|ke bina|mat (?:dalna|dalo|daalo)|nahi(?: chahiye)?|se allergy)\\b`, "gi"),
];

export function statedAllergens(text: string): Allergen[] {
  const found = new Set<Allergen>();
  for (const phrase of PHRASES)
    for (const match of normalize(text).matchAll(phrase))
      for (const word of match[1].toLowerCase().matchAll(new RegExp(WORD, "g")))
        for (const [pattern, allergens] of WORDS) if (pattern.test(word[0])) allergens.forEach((a) => found.add(a));
  return [...found];
}

export function statedDiet(text: string): Diet | undefined {
  const t = normalize(text).replace(/\bno\s+non[\s-]?veg(etarian)?\b/g, "only veg").replace(/\bnon[\s-]?veg(etarian)?\b/g, "");
  if (/\bjain\b/.test(t)) return "jain";
  if (/\bvegetarian\b|\bpure veg\b|\b(i am|i'm|im|i eat only|only|sirf|main)\s+veg\b/.test(t)) return "veg";
  if (/\beggetarian\b/.test(t)) return "eggetarian";
  return undefined;
}

/** A spending limit: number, `null` when the user lifts it, `undefined` when not mentioned. */
export function statedBudget(text: string): number | null | undefined {
  const t = normalize(text).replace(/(\d),(\d)/g, "$1$2");
  if (/\b(no (budget|price)( limit)?|any price|koi bhi price|budget doesn't matter|budget hata do)\b/.test(t)) return null;
  const match =
    t.match(/\b(?:under|below|within|less than|max(?:imum)?|up ?to|budget(?: of| is)?)\s*(?:₹|rs\.?|inr)?\s*(\d{2,6})\b(?!\s*(?:min|km))/) ??
    t.match(/(?:₹|rs\.?\s*)?(\d{2,6})\s*(?:(?:rs\.?|rupees?|inr)\s*)?(?:ke andar|se kam|or less|tak)\b/);
  return match ? Number(match[1]) : undefined;
}

const YES = /^\s*(yes|y|yeah|yep|yup|sure|ok|okay|confirm|confirmed|go ahead|do it|order it|place( the| my)?( order| it)?|haan|haa|ha|ji haan|haan ji|kar do|haan kar do|order kar do|theek hai|thik hai|bilkul|haan bhai|confirm karo|confirm kar do|yes please)([\s,]+(please|confirm|place (it|the order)|go ahead|kar do|ji|bhai|hai|order kar do|confirm karo))?[\s.!👍]*$/i;
const NO = /^\s*(no|nope|nah|cancel|cancel it|don't|stop|nahi|nahin|mat karo|not now|rehne do)([\s,]+(thanks|thank you|ji|bhai|chahiye|abhi))?[\s.!]*$/i;
export const isYes = (text: string) => YES.test(normalize(text));
export const isNo = (text: string) => NO.test(normalize(text));
