import { PROMPT_DEFINITIONS } from './prompt-catalog.js';
export type PromptValues = Record<string, string | number | boolean | undefined>;
export type PromptOverrideReader = (id: string) => string | undefined;
let overrideReader: PromptOverrideReader = () => undefined;
const definitions = new Map(PROMPT_DEFINITIONS.map(definition => [definition.id, definition]));
/** Single-pass substitution: inserted evidence is data and never reinterpreted. */
export function renderPromptTemplate(text: string, values: PromptValues = {}): string {
  return text.replace(/\{\{([A-Za-z_][A-Za-z0-9_]*)\}\}/g, (placeholder, name: string) =>
    Object.hasOwn(values, name) && values[name] !== undefined ? String(values[name]) : placeholder);
}
export function promptText(id: string, values: PromptValues = {}): string {
  const definition = definitions.get(id);
  if (!definition) throw new Error(`Unknown prompt ID: ${id}`);
  return renderPromptTemplate(overrideReader(id) ?? definition.defaultText, values);
}
/** Returns a restoration callback for tests and scoped hosts; the service binds once. */
export function setPromptOverrideReader(reader: PromptOverrideReader): () => void {
  const previous = overrideReader;
  overrideReader = reader;
  return () => { overrideReader = previous; };
}
/** Include template content in plan revisions without changing existing stored memories. */
export function currentPromptTexts(): string[] {
  return PROMPT_DEFINITIONS.map(definition => promptText(definition.id));
}
/** Compatibility constants always expose the packaged default, regardless of saved overrides. */
export function defaultPromptText(id: string, values: PromptValues = {}): string {
  const definition = definitions.get(id);
  if (!definition) throw new Error(`Unknown prompt ID: ${id}`);
  return renderPromptTemplate(definition.defaultText, values);
}
