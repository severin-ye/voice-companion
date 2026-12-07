import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import type { Nodes } from "mdast";

export type SpeechProjection = { text: string; sourceOffsets: number[] };

/** Offsets are UTF-16 boundaries in the unchanged model text, one per spoken code unit. */
export class MarkdownSpeechStream {
  private source = "";
  private emitted = 0;
  constructor(private readonly sourceStart = 0) {}

  push(chunk: string): SpeechProjection {
    this.source += chunk;
    return this.drain(false);
  }
  finish(): SpeechProjection { return this.drain(true); }

  private drain(final: boolean): SpeechProjection {
    // ponytail: reparse one speech region; incremental AST reuse if long replies become costly.
    const tree = fromMarkdown(this.source, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
    const last = tree.children.at(-1);
    let safe = this.source.length;
    if (!final && last) {
      const start = last.position!.start.offset!;
      const raw = this.source.slice(start);
      safe = start;
      if (last.type === "code") {
        const fence = raw.match(/^ {0,3}(`{3,}|~{3,})[^\n]*\n/u)?.[1];
        if (fence && new RegExp(`\\n {0,3}${fence[0]}{${fence.length},}[ \\t]*(?:\\n|$)`, "u").test(raw)) safe = this.source.length;
      } else if (last.type === "table") {
        if (/\n[ \t]*\n[ \t]*$/u.test(raw)) safe = this.source.length;
      } else {
        let uncertain = this.source.length;
        const inspect = (node: Nodes) => {
          if (node.type === "text") {
            const offset = node.position!.start.offset!;
            const literal = this.source.slice(offset, node.position!.end.offset!);
            const marker = literal.search(/[`*_~\[\]<&\\]|!(?=\[)|^!$/u);
            if (marker >= 0) uncertain = Math.min(uncertain, offset + marker);
          }
          if ("children" in node) node.children.forEach(inspect);
        };
        inspect(last);
        // A header can become a GFM table only after its following delimiter line.
        const pipeLine = raw.split("\n").findIndex(line => /(?<!\\)\|/u.test(line));
        if (pipeLine >= 0) uncertain = Math.min(uncertain, start + raw.split("\n").slice(0, pipeLine).reduce((n, s) => n + s.length + 1, 0));
        const available = this.source.slice(start, uncertain);
        const matches = [...available.matchAll(/[。！？!?；;\n]/gu)];
        const boundary = matches.at(-1);
        if (boundary) safe = start + boundary.index + boundary[0].length;
        else if (available.length >= 54) safe = start + available.length;
        // Do not cut inside a completed inline container; its formatting closes later.
        const protect = (node: Nodes) => {
          const a = node.position?.start.offset ?? 0;
          const b = node.position?.end.offset ?? 0;
          if (["strong", "emphasis", "delete", "link", "image", "inlineCode"].includes(node.type) && a < safe && b > safe) safe = b <= uncertain ? b : a;
          if ("children" in node) node.children.forEach(protect);
        };
        protect(last);
      }
    }

    let text = "";
    const offsets: number[] = [];
    const append = (value: string, ends: number[]) => { text += value; offsets.push(...ends); };
    const literal = (value: string, start: number, end: number) => {
      const raw = this.source.slice(start, end);
      let cursor = 0;
      const ends: number[] = [];
      for (const char of value) {
        const entity = raw.slice(cursor).match(/^&(?:#x[\da-f]+|#\d+|[a-z][\da-z]+);/iu)?.[0];
        if (entity) cursor += entity.length;
        else if (raw[cursor] === "\\" && raw[cursor + 1] === char) cursor += char.length + 1;
        else {
          const found = raw.indexOf(char, cursor);
          cursor = found >= 0 ? found + char.length : cursor;
        }
        ends.push(...Array(char.length).fill(Math.min(end, start + cursor)));
      }
      append(value, ends);
    };
    const visit = (node: Nodes) => {
      const start = node.position?.start.offset ?? 0;
      const end = node.position?.end.offset ?? start;
      if (node.type === "code" || node.type === "table") {
        const value = node.type === "code" ? "代码请看屏幕" : "表格请看屏幕";
        // The entire skipped block is acknowledged only after its announcement completes.
        append(value, Array(value.length - 1).fill(start).concat(end));
      } else if (node.type === "text" || node.type === "inlineCode") literal(node.value, start, end);
      else if (node.type === "image") literal(node.alt || "", start + 2, end);
      else if (node.type === "break") append("\n", [end]);
      else if ("children" in node) {
        for (const child of node.children) visit(child);
      }
      if (["strong", "emphasis", "delete", "link", "image", "inlineCode"].includes(node.type) && offsets.length) offsets[offsets.length - 1] = end;
      if (["paragraph", "heading", "code", "table", "listItem", "blockquote"].includes(node.type)) append("\n", [end]);
    };
    visit(tree);
    let count = 0;
    // Never emit a partial code/table announcement before the entire block is stable.
    for (const node of tree.children) {
      if ((node.type === "code" || node.type === "table") && node.position!.end.offset! > safe) safe = Math.min(safe, node.position!.start.offset! - 1);
    }
    while (count < offsets.length && offsets[count] <= safe) count++;
    // The trailing artificial paragraph newline must wait until that paragraph closes.
    if (!final && safe === this.source.length && last?.type === "paragraph" && !/\n\s*\n$/u.test(this.source)) {
      while (count && text[count - 1] === "\n") count--;
    }
    const output = { text: text.slice(this.emitted, count), sourceOffsets: offsets.slice(this.emitted, count).map(n => n + this.sourceStart) };
    this.emitted = Math.max(this.emitted, count);
    return output;
  }
}
