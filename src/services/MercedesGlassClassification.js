// Mercedes-Benz USA's catalogue includes both glass and related parts in
// these functional groups. A number alone must never select a glass leaf.
export const GLASS_CATEGORY_BY_TYPE = Object.freeze({
  GLASS_WINDSHIELD: "body-windshields",
  GLASS_SIDE_WINDOW: "body-side-windows",
  GLASS_REAR_WINDOW: "body-rear-windows",
  GLASS_ROOF_PANEL: "body-roof-glass",
});
export const GLASS_CATEGORY_SLUGS = Object.freeze(Object.values(GLASS_CATEGORY_BY_TYPE));

export function mercedesFunctionalGroup(article) {
  const normalized = String(article || "").normalize("NFKC").toUpperCase()
    .replace(/А/g, "A").replace(/[\s-]/g, "");
  return normalized.match(/^A\d{3}(\d{3})\d{4}(?:\d{2}|\d{4})?$/)?.[1] || null;
}

export function classifyMercedesGlass(product = {}) {
  const group = mercedesFunctionalGroup(product.articleNormalized ?? product.article_normalized ?? product.article);
  if (!group) return { typeCode: null, reason: "NOT_MERCEDES_A_NUMBER" };
  const epc = group.slice(0, 2);
  if (!["67", "69", "72", "73", "74", "78"].includes(epc)) return { typeCode: null, reason: "NON_GLAZING_GROUP" };
  const technical = product.technicalEpcGroups ?? product.technical_epc_groups;
  if (Array.isArray(technical) && technical.length && (technical.length !== 1 || String(technical[0]) !== epc)) {
    return { typeCode: null, reason: "NUMBER_EPC_CONFLICT" };
  }
  const text = [product.name, ...(product.translations || []).map(item => item?.name)]
    .filter(Boolean).join("\n").normalize("NFKC")
    .replace(/(?<=[\u0400-\u04ff])i|i(?=[\u0400-\u04ff])/giu, "і");
  const related = /(?:ущ[іи]льн|уплотн|проклад|молдинг|напрямн|направля|кр[іи]плен|креплен|кронштейн|тримач|держател|рамк|накладк|кришк|крышк|склоп[іи]д|стеклопод|склооч|стеклооч|склоом|стеклоом|дзеркал|зеркал|фар[аиы]|ламп|датчик|сенсор|клей|герметик|праймер|рем.?комплект|seal|gasket|mould|molding|guide|bracket|mount|support|spacer|frame|trim|cover|protector|regulator|wiper|washer|mirror|lamp|sensor|adhesive|bonding|glue|primer|repair\s+kit|weather.?strip|dichtung|kleb)/iu.test(text);
  if (related) return { typeCode: null, reason: "RELATED_PART_NOT_GLASS" };
  const glass = /(?:скл[оа]|склян|стекл[оа]|стеклян|glass|glasdach|scheibe|windscreen|windshield|\b(?:side|rear|quarter|vent|door)\s+window\b)/iu.test(text);
  if (!glass) return { typeCode: null, reason: "NO_GLASS_NAME" };
  const side = /(?:боков|бічн|двер[еіяй]|дверн|\bside\b|\bdoor\b|quarter|vent\s+glass|seiten|t[üu]r)/iu.test(text)
    || (["72", "73"].includes(epc) && /(?:^|\n)\s*(?:glass(?:\s+pane)?|скло|стекло)(?!\p{L})/iu.test(text));
  const roof = /(?:панорам|дах[уа]?|люк|крыш[аеи]|roof|panorama|dach)/iu.test(text);
  const rear = /(?:задн|rear|back\s*(?:glass|window|light)|heck)/iu.test(text);
  const front = /(?:лобов|в[іе]тров|windscreen|windshield|windschutzscheibe|windscheibe|windsch\.?\s*scheibe|front\s+glass)/iu.test(text);
  let typeCode = null;
  if (roof && !side && epc === "78") typeCode = "GLASS_ROOF_PANEL";
  else if (side && !roof && !front && ["67", "69", "72", "73"].includes(epc)) typeCode = "GLASS_SIDE_WINDOW";
  else if (rear && !side && !roof && !front && ["67", "74"].includes(epc)) typeCode = "GLASS_REAR_WINDOW";
  else if (front && !side && !rear && !roof && epc === "67") typeCode = "GLASS_WINDSHIELD";
  return { typeCode, reason: typeCode ? "NUMBER_AND_GLASS_NAME" : "AMBIGUOUS_GLASS_TYPE" };
}
