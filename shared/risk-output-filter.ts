export const UPSTREAM_RISK_SIGNATURE =
  "The request was rejected because it was considered high risk";

export const RISK_OUTPUT_FALLBACK = "用户……别为难我了，我们说点别的好不好？";

const SIGNATURE_WORDS = UPSTREAM_RISK_SIGNATURE.toLocaleLowerCase("en-US").split(" ");
const TAIL_PUNCTUATION = "\\s.!?。！？…、,，;；";
const RISK_TAIL_PATTERN = new RegExp(
  SIGNATURE_WORDS.join("\\s+") + `(?=[${TAIL_PUNCTUATION}]*$)`,
  "gi",
);

type RiskTail = { start: number; end: number };

function findRiskTail(text: string): RiskTail | undefined {
  if (!/[t]/iu.test(text)) return undefined;
  let last: RiskTail | undefined;
  for (const match of text.matchAll(RISK_TAIL_PATTERN)) {
    if (match.index === undefined) continue;
    last = { start: match.index, end: match.index + match[0].length };
  }
  return last;
}

function isOnlyWrapperPunctuation(text: string): boolean {
  return !text || /^[\s"'“”‘’「」『』()[\]{}:：.!?。！？…、,，;；-]*$/u.test(text);
}

/** Removes only the fixed upstream rejection sentence when it is the reply tail. */
export function sanitizeAssistantText(text: string): string {
  const tail = findRiskTail(text);
  if (!tail) return text;
  const before = text.slice(0, tail.start);
  if (isOnlyWrapperPunctuation(before)) return RISK_OUTPUT_FALLBACK;
  return before.trimEnd();
}

function isPotentialRiskPrefix(value: string): boolean {
  const lower = value.toLocaleLowerCase("en-US");
  let cursor = 0;
  for (let index = 0; index < SIGNATURE_WORDS.length; index += 1) {
    if (index > 0) {
      if (cursor >= lower.length) return true;
      if (!/\s/u.test(lower[cursor])) return false;
      while (cursor < lower.length && /\s/u.test(lower[cursor])) cursor += 1;
      if (cursor >= lower.length) return true;
    }
    const word = SIGNATURE_WORDS[index];
    const remaining = lower.slice(cursor);
    const comparedLength = Math.min(remaining.length, word.length);
    if (remaining.slice(0, comparedLength) !== word.slice(0, comparedLength)) return false;
    cursor += comparedLength;
    if (comparedLength < word.length) return true;
  }
  return new RegExp(`^[${TAIL_PUNCTUATION}]*$`, "u").test(lower.slice(cursor));
}

function potentialTailStart(text: string): number {
  for (let index = 0; index < text.length; index += 1) {
    if (text[index].toLocaleLowerCase("en-US") !== "t") continue;
    if (isPotentialRiskPrefix(text.slice(index))) return index;
  }
  return text.length;
}

/**
 * Delays only a possible suffix of the signature. This keeps ordinary deltas
 * streaming while ensuring no candidate reaches a text or audio consumer.
 */
export async function* filterRiskyTail(
  deltas: AsyncIterable<string>,
  options: { onRejected?: () => void } = {},
): AsyncGenerator<string> {
  let pending = "";
  for await (const delta of deltas) {
    if (!delta) continue;
    pending += delta;
    const safeLength = potentialTailStart(pending);
    if (safeLength === 0) continue;
    const safe = pending.slice(0, safeLength);
    pending = pending.slice(safeLength);
    if (safe) {
      yield safe;
    }
  }

  const tail = findRiskTail(pending);
  if (!tail) {
    if (pending) yield pending;
    return;
  }
  options.onRejected?.();
  const before = pending.slice(0, tail.start).trimEnd();
  if (before && !isOnlyWrapperPunctuation(before)) yield before;
}
