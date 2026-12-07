import { describe, expect, it } from "vitest";
import {
  appendLocalClockContext,
  buildLocalClockContext,
  resolveLocalClockAnswer,
} from "../shared/local-clock.js";

describe("local clock answers", () => {
  const now = new Date(2026, 8, 1, 19, 43, 0);

  it("answers current time from the host clock without invoking a model", () => {
    expect(resolveLocalClockAnswer("现在是几点？", now)).toBe(
      "用户，现在是晚上7点43分。",
    );
  });

  it("answers the current date and weekday from the host clock", () => {
    expect(resolveLocalClockAnswer("今天几号，星期几？", now)).toBe(
      "用户，今天是2026年9月1日，星期二。",
    );
  });

  it("does not hijack ordinary conversation that merely mentions time", () => {
    expect(resolveLocalClockAnswer("我觉得时间过得很快。", now)).toBeUndefined();
  });

  it("formats one authoritative Seoul/Windows context with offset and usage guidance", () => {
    expect(buildLocalClockContext(new Date("2026-09-01T11:43:00.000Z"), "Asia/Seoul")).toBe([
      "[当前 Windows 本地时间]",
      "权威时钟：2026年09月01日 星期二 20:43（Asia/Seoul，Windows 本地时区，UTC+09:00）。",
      "此时间只供理解“今天、刚才、今晚”等当前情境；除非用户询问时间或回答确有必要，否则无需机械报时。这是运行服务的主机时间，不证明用户所在地或时区相同；用户询问自己的当地时间而地点或时区未知时应说明缺口，不直接把主机时刻说成用户当地时间。用户明确给出的当前场景与时刻仍按其原话理解。",
      "[/当前 Windows 本地时间]",
    ].join("\n"));
  });

  it("replaces an older clock block instead of accumulating it in conversation context", () => {
    const first = appendLocalClockContext("persona", new Date("2026-09-01T11:43:00.000Z"), "Asia/Seoul");
    const second = appendLocalClockContext(first, new Date("2026-09-01T11:44:00.000Z"), "Asia/Seoul");
    expect(second.match(/\[当前 Windows 本地时间\]/g)).toHaveLength(1);
    expect(second).toContain("20:44");
    expect(second).not.toContain("20:43");
  });
});
