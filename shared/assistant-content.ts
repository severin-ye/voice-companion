export type AssistantSegment = {
  kind: "speech" | "action" | "voice";
  text: string;
};

const OPEN_TAGS = ["<action>", "<voice>"] as const;
const LEGACY_OPENERS = ["（", "("] as const;

// Cue tags and legacy parentheses inside Markdown literals belong to the document.
function isMarkdownLiteral(prefix: string): boolean {
  let code = "";
  let fenced = false;
  let brackets = 0;
  let destination = 0;
  for (const token of prefix.matchAll(/\\[\s\S]|`+|~{3,}|\[|\]|\(|\)/gu)) {
    const value = token[0];
    const lineStart = /(?:^|\n)[ \t]{0,3}$/u.test(prefix.slice(0, token.index));
    if (code) {
      if (value[0] === code[0] && (fenced ? value.length >= code.length && lineStart : value === code)) code = "";
    } else if (value[0] === "`" || (value[0] === "~" && lineStart)) {
      code = value;
      fenced = value.length >= 3 && lineStart;
    } else if (value === "[") brackets++;
    else if (value === "]") brackets = Math.max(0, brackets - 1);
    else if (value === "(" && (destination || prefix[token.index - 1] === "]")) destination++;
    else if (value === ")" && destination) destination--;
  }
  return Boolean(code || brackets || destination || prefix.endsWith("]") || /(?:^|\n)(?: {4}|\t)[^\n]*$/u.test(prefix));
}

function appendSegment(target: AssistantSegment[], segment: AssistantSegment): void {
  if (!segment.text) return;
  const previous = target.at(-1);
  if (previous?.kind === segment.kind && segment.kind === "speech") {
    previous.text += segment.text;
    return;
  }
  target.push(segment);
}

function normalizedCue(text: string): string {
  return text.replace(/\s+/gu, "").replace(/[，。！？!?；;、]/gu, "");
}

function heldTagPrefixLength(value: string): number {
  let held = 0;
  for (const tag of OPEN_TAGS) {
    for (let length = 1; length < tag.length; length += 1) {
      if (value.endsWith(tag.slice(0, length))) held = Math.max(held, length);
    }
  }
  return held;
}

export class AssistantContentStream {
  private buffer = "";
  private source = "";
  private mode: AssistantSegment["kind"] = "speech";
  private closingTag = "";
  private legacyOpener = "";
  private readonly seenVoiceCues = new Set<string>();

  push(chunk: string): AssistantSegment[] {
    this.buffer += chunk;
    this.source += chunk;
    return this.drain(false);
  }

  finish(): AssistantSegment[] {
    return this.drain(true);
  }

  private drain(final: boolean): AssistantSegment[] {
    const output: AssistantSegment[] = [];
    while (this.buffer) {
      if (this.mode === "speech") {
        const candidates = [...OPEN_TAGS, ...LEGACY_OPENERS]
          .map((tag) => {
            let index = this.buffer.indexOf(tag);
            while (index >= 0 && isMarkdownLiteral(this.source.slice(0, this.source.length - this.buffer.length + index))) {
              index = this.buffer.indexOf(tag, index + tag.length);
            }
            return { tag, index };
          })
          .filter((entry) => entry.index >= 0)
          .sort((left, right) => left.index - right.index);
        const next = candidates[0];
        if (next) {
          appendSegment(output, { kind: "speech", text: this.buffer.slice(0, next.index) });
          this.buffer = this.buffer.slice(next.index + next.tag.length);
          this.legacyOpener = next.tag === "（" || next.tag === "(" ? next.tag : "";
          this.mode = next.tag === "<action>" ? "action" : "voice";
          this.closingTag = next.tag === "<action>"
            ? "</action>"
            : next.tag === "<voice>"
              ? "</voice>"
              : next.tag === "（" ? "）" : ")";
          continue;
        }
        const held = final ? 0 : heldTagPrefixLength(this.buffer);
        appendSegment(output, {
          kind: "speech",
          text: held ? this.buffer.slice(0, -held) : this.buffer,
        });
        this.buffer = held ? this.buffer.slice(-held) : "";
        break;
      }

      const closeIndex = this.buffer.indexOf(this.closingTag);
      if (closeIndex < 0) {
        if (final) {
          const text = this.buffer.trim();
          if (this.legacyOpener) appendSegment(output, { kind: "speech", text: this.legacyOpener + this.buffer });
          else if (text) appendSegment(output, { kind: "voice", text });
          this.buffer = "";
          this.mode = "speech";
        }
        break;
      }

      const raw = this.buffer.slice(0, closeIndex);
      const text = raw.trim();
      this.buffer = this.buffer.slice(closeIndex + this.closingTag.length);
      if (this.legacyOpener && !/(?:声音|语气|轻声|柔声|低声|小声|声线|音调)/u.test(text)) {
        appendSegment(output, { kind: "speech", text: this.legacyOpener + raw + this.closingTag });
      } else if (text) {
        if (this.mode === "voice") {
          const key = normalizedCue(text);
          if (!this.seenVoiceCues.has(key)) {
            this.seenVoiceCues.add(key);
            appendSegment(output, { kind: "voice", text });
          }
        } else {
          appendSegment(output, { kind: "action", text });
        }
      }
      this.mode = "speech";
      this.closingTag = "";
      this.legacyOpener = "";
    }
    return output;
  }
}

function parseLegacyContent(value: string): AssistantSegment[] {
  const segments: AssistantSegment[] = [];
  const pattern = /[（(]([\s\S]*?)[）)]/gu;
  let cursor = 0;
  for (const match of value.matchAll(pattern)) {
    if (match.index === undefined) continue;
    appendSegment(segments, { kind: "speech", text: value.slice(cursor, match.index) });
    const text = match[1].trim();
    if (text) appendSegment(segments, { kind: "voice", text });
    cursor = match.index + match[0].length;
  }
  appendSegment(segments, { kind: "speech", text: value.slice(cursor) });
  return segments;
}

export function parseAssistantContent(
  value: string,
  options: { legacy?: boolean } = {},
): AssistantSegment[] {
  if (options.legacy && !value.includes("<action>") && !value.includes("<voice>")) {
    return parseLegacyContent(value);
  }
  const stream = new AssistantContentStream();
  return coalesceAssistantSegments([...stream.push(value), ...stream.finish()]);
}

export function coalesceAssistantSegments(segments: AssistantSegment[]): AssistantSegment[] {
  const output: AssistantSegment[] = [];
  for (const segment of segments) appendSegment(output, { ...segment });
  return output;
}

export function assistantSegmentsToDisplayText(segments: AssistantSegment[]): string {
  return segments.map((segment) => segment.kind === "speech" ? segment.text : `（${segment.text}）`).join("");
}

export function assistantSegmentsToSpokenText(segments: AssistantSegment[]): string {
  return segments
    .filter((segment) => segment.kind !== "voice")
    .map((segment) => segment.kind === "action" ? `（${segment.text}）` : segment.text)
    .join("");
}

export function assistantSegmentsToModelText(segments: AssistantSegment[]): string {
  return segments
    .filter((segment) => segment.kind !== "voice")
    .map((segment) => segment.kind === "action" ? `<action>${segment.text}</action>` : segment.text)
    .join("");
}

export function sanitizeLegacyAssistantHistory(value: string): string {
  return value
    .replace(/[（(][\s\S]*?[）)]/gu, "")
    .replace(/\n[\t ]*\n(?:[\t ]*\n)+/gu, "\n\n")
    .trim();
}

export function assistantTurnToModelText(
  content: string,
  segments?: AssistantSegment[],
  playback?: {
    interrupted: boolean;
    incomplete: boolean;
    spokenPrefix: string;
    modelTextOffset?: number;
  },
): string {
  const original = segments?.length
    ? assistantSegmentsToModelText(segments)
    : sanitizeLegacyAssistantHistory(content);
  const base = original.trim();
  if (!playback?.interrupted || !playback.incomplete) return base;
  const marker = "\n[用户在此打断；以下为已生成但未播给用户的内容（播放位置为估计）]\n";
  if (Number.isInteger(playback.modelTextOffset) && playback.modelTextOffset! >= 0 && playback.modelTextOffset! <= original.length) {
    const boundary = Math.max(0, Math.min(base.length, playback.modelTextOffset! - (original.length - original.trimStart().length)));
    return base.slice(0, boundary) + marker + base.slice(boundary);
  }
  const prefix = playback.spokenPrefix.replace(/\s/gu, "");
  if (!prefix) return marker + base;
  // TTS trims sentence whitespace and reads action tags as parentheses.
  // Map those audible characters back to the unchanged model text.
  let matched = "";
  for (const unit of base.matchAll(/<action>|<\/action>|[\s\S]/gu)) {
    const spoken = unit[0] === "<action>" ? "（" : unit[0] === "</action>" ? "）" : unit[0];
    matched += spoken.replace(/\s/gu, "");
    if (!prefix.startsWith(matched)) break;
    if (matched === prefix) {
      const boundary = unit.index + unit[0].length;
      return base.slice(0, boundary) + marker + base.slice(boundary);
    }
  }
  // Legacy records may not align. Preserve all text without inventing a boundary.
  return `[回答被打断；已播前缀估计：${playback.spokenPrefix}。无法对齐分隔位置，以下全文不代表用户已听完。]\n${base}`;
}
