export type PersonaCard = {
  id: string;
  title: string;
  body: string;
};

export type PersonaCardDocument = {
  preamble: string;
  cards: PersonaCard[];
};

function cardHeading(line: string): string | undefined {
  const plain = line.trim().replace(/^#{1,2}\s+/, "");
  const numbered = plain.match(/^[一二三四五六七八九十百〇零]+、\s*(.+)$/u);
  if (numbered) return numbered[1].trim();
  if (plain === "核心人格总结") return plain;
  return undefined;
}

function stableId(title: string, occurrence: number): string {
  let hash = 2166136261;
  for (const char of title) {
    hash ^= char.codePointAt(0) || 0;
    hash = Math.imul(hash, 16777619);
  }
  return `persona-${(hash >>> 0).toString(36)}-${occurrence}`;
}

export function parsePersonaCards(markdown: string): PersonaCardDocument {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const boundaries: Array<{ index: number; title: string; bodyStart: number }> = [];
  for (let index = 0; index < lines.length; index += 1) {
    const title = cardHeading(lines[index]);
    if (!title) continue;
    const hasUnderline = /^-{3,}\s*$/u.test(lines[index + 1] || "");
    boundaries.push({ index, title, bodyStart: index + (hasUnderline ? 2 : 1) });
  }
  if (!boundaries.length) throw new Error("没有识别到一级人设章节");
  const counts = new Map<string, number>();
  const cards = boundaries.map((boundary, index) => {
    const next = boundaries[index + 1]?.index ?? lines.length;
    const occurrence = (counts.get(boundary.title) || 0) + 1;
    counts.set(boundary.title, occurrence);
    return {
      id: stableId(boundary.title, occurrence),
      title: boundary.title,
      body: lines.slice(boundary.bodyStart, next).join("\n").trim(),
    };
  });
  return {
    preamble: lines.slice(0, boundaries[0].index).join("\n").trim(),
    cards,
  };
}

export function serializePersonaCards(document: PersonaCardDocument): string {
  if (!document.preamble.trim()) throw new Error("人设总标题不能为空");
  if (!document.cards.length) throw new Error("至少需要一张人设卡片");
  const sections = document.cards.map((card, index) => {
    const title = card.title.trim();
    const body = card.body.trim();
    if (!title) throw new Error("人设卡片标题不能为空");
    if (!body) throw new Error("人设卡片正文不能为空");
    return `${chineseOrdinal(index + 1)}、${title}\n------\n\n${body}`;
  });
  return `${document.preamble.trim()}\n\n${sections.join("\n\n")}`;
}

function chineseOrdinal(value: number): string {
  const digits = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九"];
  if (value < 10) return digits[value];
  if (value < 20) return `十${value === 10 ? "" : digits[value % 10]}`;
  if (value < 100) return `${digits[Math.floor(value / 10)]}十${value % 10 ? digits[value % 10] : ""}`;
  return String(value);
}
