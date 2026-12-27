/** Turns Hindi (Devanagari) and Hinglish into the plain English words the parsers understand. */
const PHRASES: [string, string][] = [
  ["के अंदर", " ke andar "], ["से कम", " se kam "], ["के बिना", " ke bina "], ["से एलर्जी", " se allergy "],
  ["मत डालना", " mat dalna "], ["मत डालो", " mat dalo "], ["नहीं चाहिए", " nahi chahiye "], ["गुलाब जामुन", " gulab jamun "],
  ["कर दो", " kar do "], ["दे दो", " de do "], ["मंगवा दो", " mangwa do "], ["भेज दो", " bhej do "], ["हटा दो", " hata do "],
  ["फिर से", " again "],
];

const WORDS: Record<string, string> = Object.fromEntries(
  `पनीर:paneer चिकन:chicken बिरयानी:biryani बिरियानी:biryani डोसा:dosa दोसा:dosa इडली:idli सांभर:sambar मसाला:masala
  बटर:butter दाल:dal मखनी:makhani नूडल्स:noodles राइस:rice चावल:rice फ्राइड:fried थाली:thali सलाद:salad खिचड़ी:khichdi
  पाव:pav भाजी:bhaji वड़ा:vada वडा:vada पूरी:puri पानी:pani भेल:bhel पराठा:paratha आलू:aloo छोले:chole भटूरे:bhature
  मटन:mutton अंडा:egg अंडे:egg अण्डा:egg एग:egg फिश:fish मछली:fish प्रॉन:prawn झींगा:prawn करी:curry ब्राउनी:brownie रसमलाई:rasmalai
  मंचूरियन:manchurian पिज़्ज़ा:pizza पिज्जा:pizza बर्गर:burger मोमोज:momos चाइनीज:chinese चाइनीज़:chinese साउथ:south
  नॉर्थ:north इंडियन:indian स्ट्रीट:street फूड:food डेज़र्ट:dessert मिठाई:dessert मीठा:sweet तीखा:spicy स्पाइसी:spicy मसालेदार:spicy
  सस्ता:cheap हल्का:light शाकाहारी:vegetarian वेजिटेरियन:vegetarian वेज:veg जैन:jain मूंगफली:peanut पीनट:peanut दूध:dairy डेयरी:dairy लैक्टोज:dairy ग्लूटेन:gluten सोया:soy काजू:cashew
  बादाम:almond एक:ek दो:do तीन:teen चार:char पांच:paanch पाँच:paanch दस:10 और:aur बिना:bina रुपए:rupees रुपये:rupees
  मिनट:min मिनिट:min ऑर्डर:order आर्डर:order कार्ट:cart कैंसल:cancel कैंसिल:cancel रद्द:cancel ट्रैक:track कहाँ:where कहां:where मेन्यू:menu
  मेनू:menu रेस्टोरेंट:restaurant दिखाओ:show दिखाइए:show बताओ:show हटाओ:remove निकालो:remove खाली:empty साफ:clear खाना:food चाहिए:chahiye
  मंगाओ:order मंगवाओ:order हाँ:haan हां:haan जी:ji नहीं:nahi ठीक:theek है:hai बस:bas नमस्ते:namaste धन्यवाद:thanks
  शुक्रिया:thanks पिछला:last वही:same फिर:again दोबारा:again रीऑर्डर:reorder से:se कुछ:kuch दूसरा:second पहला:first तीसरा:third
  मेरा:my मेरी:my मेरे:my मुझे:me मैं:i हूँ:am हूं:am सिर्फ:only केवल:only एलर्जी:allergy बिल:bill तक:tak कम:less ज्यादा:more मत:mat करो:karo करना:karna`
    .split(/\s+/)
    .map((pair) => pair.split(":")),
);

const strip = (s: string) => s.normalize("NFD").replace(/\u093c/g, "");
const CLEAN_PHRASES = PHRASES.map(([k, v]) => [strip(k), v] as const);
const CLEAN_WORDS = new Map(Object.entries(WORDS).map(([k, v]) => [strip(k), v]));

export function normalize(text: string): string {
  let t = strip(text.toLowerCase().replace(/’/g, "'").replace(/\bkardo\b/g, "kar do")).replace(/[०-९]/g, (d) => String(d.charCodeAt(0) - 0x966));
  for (const [hindi, english] of CLEAN_PHRASES) t = t.replaceAll(hindi, english);
  t = t.replace(/[\u0900-\u097f]+/g, (word) => CLEAN_WORDS.get(word) ?? word);
  return t.replace(/[।!?]+/g, " ").replace(/\s+/g, " ").trim();
}
