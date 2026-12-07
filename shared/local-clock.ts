import { promptText } from "./prompt-runtime.js";
const WEEKDAYS = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];
const CLOCK_CONTEXT_START = "[当前 Windows 本地时间]";
const CLOCK_CONTEXT_END = "[/当前 Windows 本地时间]";

function clockParts(now: Date, timeZone: string): Record<string, string> {
  return Object.fromEntries(new Intl.DateTimeFormat("zh-CN", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "long",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZoneName: "longOffset",
  }).formatToParts(now).filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
}

export function buildLocalClockContext(
  now = new Date(),
  timeZone = new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
): string {
  const parts = clockParts(now, timeZone);
  const offset = (parts.timeZoneName || "GMT").replace(/^GMT/, "UTC").replace(/^UTC$/, "UTC+00:00");
  return [
    CLOCK_CONTEXT_START,
    promptText("clock.context.time", {"value1": parts.year, "value2": parts.month, "value3": parts.day, "value4": parts.weekday, "value5": parts.hour, "value6": parts.minute, "value7": timeZone, "value8": offset}),
    promptText("clock.context.usage"),
    CLOCK_CONTEXT_END,
  ].join("\n");
}

export function stripLocalClockContext(system: string): string {
  const escapedStart = CLOCK_CONTEXT_START.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const escapedEnd = CLOCK_CONTEXT_END.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return system.replace(new RegExp(`${escapedStart}[\\s\\S]*?${escapedEnd}`, "g"), "").trimEnd();
}

export function appendLocalClockContext(system: string, now = new Date(), timeZone?: string): string {
  return `${stripLocalClockContext(system)}\n\n${buildLocalClockContext(now, timeZone)}`;
}

function timeOfDay(hour: number): string {
  if (hour < 6) return "凌晨";
  if (hour < 12) return "上午";
  if (hour < 18) return "下午";
  return "晚上";
}

function twelveHour(hour: number): number {
  const value = hour % 12;
  return value === 0 ? 12 : value;
}

export function resolveLocalClockAnswer(query: string, now = new Date()): string | undefined {
  const normalized = query.replace(/[\s，。！？、,.!?]/g, "");
  const asksTime = /^(现在|当前)?(是)?(几点|什么时间|时间是多少)$/.test(normalized)
    || /^(现在|当前)时间$/.test(normalized);
  const asksDate = /^(今天|现在|当前)?(是)?(几号|什么日期|日期是多少|星期几|周几)$/.test(normalized)
    || /^(今天)?(几号|什么日期).*(星期几|周几)$/.test(normalized);

  if (asksTime) {
    const minute = now.getMinutes();
    return `用户，现在是${timeOfDay(now.getHours())}${twelveHour(now.getHours())}点${minute ? `${minute}分` : "整"}。`;
  }
  if (asksDate) {
    return `用户，今天是${now.getFullYear()}年${now.getMonth() + 1}月${now.getDate()}日，${WEEKDAYS[now.getDay()]}。`;
  }
  return undefined;
}
