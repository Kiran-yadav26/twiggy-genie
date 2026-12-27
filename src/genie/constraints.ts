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
const FILLER = "(?:(?:any|all|kind of|type of|sort of|the|added|also)\\s+)*";
const LIST = `${WORD}(?:\\s*(?:,|and|or|&|aur)\\s*${FILLER}${WORD})*`;
const PHRASES = [
  new RegExp(`\\b(?:no|without|avoid|bina|bagair|don't add|dont add|hold the)\\s+${FILLER}(${LIST})`, "gi"),
  new RegExp(`\\b(${LIST})[\\s-]*(?:free|ke bina|mat (?:dalna|dalo|daalo)|nahi(?: chahiye)?)\\b`, "gi"),
];
/** After one of these, every allergen named in the same sentence counts, in any word order. */
const STRONG = /\b(allerg\w*|intoleran\w*|don't eat|dont eat|do not eat|can't eat|cant eat|cannot eat|can't have|cannot have|hate)\b/;
const sentences = (text: string) => normalize(text).replace(/’/g, "'").split(/[.;\n]+/);

export function statedAllergens(text: string): Allergen[] {
  const found = new Set<Allergen>();
  const collect = (phrase: string) => {
    for (const word of phrase.matchAll(new RegExp(`\\b${WORD}\\b`, "g")))
      for (const [pattern, allergens] of WORDS) if (pattern.test(word[0])) allergens.forEach((a) => found.add(a));
  };
  for (const sentence of sentences(text)) {
    if (STRONG.test(sentence)) collect(sentence);
    for (const phrase of PHRASES) for (const match of sentence.matchAll(phrase)) collect(match[1]);
    if (/\bvegan\b/.test(sentence)) found.add("dairy").add("egg");
  }
  return [...found];
}

/** An allergy we can't filter (say sesame): better to stop than to order as if it weren't there. */
export function unknownAllergy(text: string): boolean {
  const t = normalize(text);
  return /\b(allerg\w*|intoleran\w*)\b/.test(t) && !statedAllergens(text).length &&
    !/\b(no|not|without any) (\w+ )?allerg|allergic to (nothing|anything)|allergy nahi/.test(t);
}

/** The message minus its restrictions, so "allergic to egg" is never read as an order for egg. */
export function withoutRestrictions(text: string): string {
  return sentences(text)
    .map((sentence) => {
      let out = sentence;
      for (const phrase of PHRASES) out = out.replace(phrase, " , ");
      return STRONG.test(out) ? out.replace(new RegExp(`\\b${WORD}\\b`, "g"), " ") : out;
    })
    .join(" , ");
}

export function statedDiet(text: string): Diet | undefined {
  const t = normalize(text)
    .replace(/\bno\s+non[\s-]?veg(etarian)?\b/g, "only veg")
    .replace(/\b(non[\s-]?|not (a )?|no longer (a )?)veg(etarian|an)?\b/g, "");
  if (/\bjain\b/.test(t)) return "jain";
  if (/\b(vegetarian|vegan|pure veg|veg only|only veg|sirf veg|veg (khana|food))\b|\b(i am|i'm|im|i eat only|only|sirf|main)\s+veg\b/.test(t)) return "veg";
  if (/\beggetarian\b/.test(t)) return "eggetarian";
  return undefined;
}

/** A spending limit: number, `null` when the user lifts it, `undefined` when not mentioned. */
export function statedBudget(text: string): number | null | undefined {
  const t = normalize(text).replace(/(\d),(\d)/g, "$1$2");
  if (/\b(no (budget|price)( limit)?|any price|koi bhi price|budget doesn't matter|budget hata do)\b/.test(t)) return null;
  const match =
    t.match(/\b(?:under|below|within|less than|not more than|no more than|max(?:imum)?|up ?to|budget(?: of| is)?)\s*(?:₹|rs\.?|inr)?\s*(\d{2,6})\b(?!\s*(?:min|km))/) ??
    t.match(/(\d{2,6})\s*(?:(?:rs\.?|rupees?|inr|₹)\s*)?(?:ke andar|se kam|or less|tak|max(?:imum)?|ka khana|ke (?:andar|neeche))\b/);
  return match ? Number(match[1]) : undefined;
}

const YES_WORDS = /^(yes|y|yeah|yep|yup|sure|ok|okay|confirm|confirmed|haan|haa|ha|theek|thik|bilkul|👍)$/;
const YES_PHRASE = /\b(go ahead|do it|place (it|the order|my order|order)|order it|kar do|confirm karo)\b/;
const YES_FILLER = /^(please|it|the|my|order|place|go|ahead|do|kar|karo|ji|bhai|hai|now|and|confirm)$/;
const NO = /^\s*(no|nope|nah|cancel|cancel it|don't|stop|nahi|nahin|mat karo|not now|rehne do)([\s,]+(thanks|thank you|ji|bhai|chahiye|abhi))?[\s.!]*$/i;

/** Only a plain, whole-message yes: questions, negations and extra requests don't count. */
export function isYes(text: string): boolean {
  if (/[?？]/.test(text)) return false;
  const t = normalize(text);
  const words = t.split(/[\s,.]+/).filter(Boolean);
  if (!words.length || !words.every((w) => YES_WORDS.test(w) || YES_FILLER.test(w))) return false;
  return words.some((w) => YES_WORDS.test(w)) || YES_PHRASE.test(t);
}
export const isNo = (text: string) => NO.test(normalize(text));
/** "don't cancel", "cancel mat karo", "do not order anything". */
export const isNegatedAction = (text: string) =>
  /\b(don't|dont|do not|never|not to|please don't)\s+(\w+\s+)?(cancel|order|place|add|buy)\b|\b(cancel|order|add)\s+(mat|nahi)\b|\bmat (cancel|order) (karo|karna)\b/.test(
    normalize(text).replace(/’/g, "'"));
