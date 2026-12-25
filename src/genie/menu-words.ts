/** Understands dish names in free text: multiple items, quantities, and small spelling mistakes. */
import { readFileSync } from "node:fs";

const dishes = JSON.parse(readFileSync(new URL("../../data/dishes.json", import.meta.url), "utf8")) as { name: string }[];
export const DISH_NAMES = [...new Set(dishes.map((d) => d.name.toLowerCase().replace(/ \((combo|large|regular|special)\)$/, "")))];
const DISH_WORDS = new Set(DISH_NAMES.flatMap((n) => n.replace(/[()]/g, "").split(" ")));

const ALIASES: Record<string, string> = {
  biriyani: "biryani", briyani: "biryani", biryanis: "biryani", panner: "paneer", pneer: "paneer", idly: "idli",
  idlis: "idli", dosas: "dosa", dosai: "dosa", chiken: "chicken", chikn: "chicken", noodle: "noodles",
  rolls: "roll", salads: "salad", thalis: "thali", parathas: "paratha", parantha: "paratha", brownies: "brownie",
  vadapav: "vada pav", wada: "vada", pavbhaji: "pav bhaji", panipuri: "pani puri", golgappa: "pani puri",
  golgappe: "pani puri", puchka: "pani puri", bhelpuri: "bhel puri", gulabjamun: "gulab jamun", jamun: "jamun",
  cholle: "chole", daal: "dal", prawns: "prawn", jinga: "prawn", machli: "fish", anda: "egg", chawal: "rice",
  sambhar: "sambar", upama: "upma", khichadi: "khichdi",
};

/** Common things people ask for that no Twiggy restaurant sells. */
export const NOT_SOLD = /\b(pizza|burger|pasta|momos?|burgers|pizzas|sandwich(es)?|fries|coke|pepsi|cola|soft drink|juice|coffee|chai|tea|ice ?cream|cake|shawarma|sushi|tacos?|maggi|lassi|milkshake|shake|water bottle)\b/;

function distance(a: string, b: string): number {
  let previous = [...Array(b.length + 1).keys()];
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++)
      row[j] = Math.min(previous[j] + 1, row[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    previous = row;
  }
  return previous[b.length];
}

/** Ordinary words that are one letter away from a dish word and must not be "corrected" into it. */
const PLAIN = new Set(["light", "nice", "price", "most", "same", "last", "more", "show", "list", "cart", "menu", "want",
  "with", "from", "make", "some", "good", "best", "food", "meal", "what", "that", "this", "have", "cheap", "sweet", "spicy"]);

function correct(word: string): string {
  if (ALIASES[word]) return ALIASES[word];
  if (DISH_WORDS.has(word) || PLAIN.has(word) || word.length < 5) return word;
  const allowed = word.length >= 8 ? 2 : 1;
  for (const candidate of DISH_WORDS)
    if (candidate.length >= 4 && candidate[0] === word[0] && distance(word, candidate) <= allowed) return candidate;
  return word;
}

const NUMBERS: Record<string, number> = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, ten: 10, dozen: 12,
  ek: 1, do: 2, teen: 3, char: 4, chaar: 4, paanch: 5, panch: 5,
};
export const toNumber = (word: string): number | undefined => (/^\d{1,2}$/.test(word) ? Number(word) : NUMBERS[word]);

export function fixSpelling(text: string): string {
  return text.replace(/[a-z]+/g, correct);
}

export interface Item {
  query: string;
  quantity?: number;
}

/** "2 paneer butter masala and ek gulab jamun" -> two items. `text` must already be spell-fixed. */
export function findItems(text: string): Item[] {
  // "kar do" / "de do" mean "do it", not "two".
  // "no peanuts" or "allergic to egg" is a restriction, not a request for that food.
  const wanted = text
    .replace(/\b(no|without|avoid|bina|bagair|allergic to|allergy to|don't add)\s+(any\s+)?[a-z]+(\s*(,|and|or|aur)\s*(egg|peanut|soy|dairy|gluten|prawn|crab)s?)*/g, " , ")
    .replace(/[a-z]+[\s-]+(free|allergy|allergic|ke bina|mat (dalna|dalo|daalo)|nahi chahiye|se allergy)\b/g, " , ");
  const cleaned = wanted.replace(/\b(kar|de|mangwa|bhej|hata|laga) do\b/g, " ").replace(/\b(under|below|within) ₹? ?\d+|\d+ ?(min\w*|rs|rupees|ke andar|se kam)\b|₹ ?\d+/g, " ");
  const items: Item[] = [];
  for (const segment of cleaned.split(/,|\+|&|\b(?:and|aur|plus|also|then)\b/)) {
    const words = segment.match(/[a-z]+|\d+/g) ?? [];
    let best: string[] = [];
    let run: string[] = [];
    let start = 0;
    let bestStart = 0;
    words.forEach((w, i) => {
      if (DISH_WORDS.has(w) && !(w === "veg" && !DISH_WORDS.has(words[i + 1]))) {
        if (!run.length) start = i;
        run.push(w);
        if (run.length > best.length) [best, bestStart] = [[...run], start];
      } else run = [];
    });
    if (!best.length) continue;
    const quantity = words.slice(0, bestStart).map(toNumber).filter((n) => n !== undefined).at(-1) ??
      toNumber(words[bestStart + best.length] === "x" ? (words[bestStart + best.length + 1] ?? "") : "");
    items.push({ query: best.join(" "), quantity });
  }
  return items;
}
