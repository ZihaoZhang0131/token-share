import type { AnalyticsPeriod } from "./types";

export const BEIJING = "Asia/Shanghai";
export type CalendarMode = "calendar_month" | "week" | "custom";
export interface UsageQuery {
  period: AnalyticsPeriod;
  anchor?: string;
  start_date?: string;
  end_date?: string;
}

// Calendar arithmetic uses UTC date-only values, independent of the browser's zone/DST.
export function dateKey(date: Date) {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: BEIJING }).format(date);
}
export function addDays(day: string, amount: number) {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + amount);
  return date.toISOString().slice(0, 10);
}
export function calendarBounds(mode: "calendar_month" | "week", anchor: string): [string, string] {
  const date = new Date(`${anchor}T00:00:00Z`);
  if (mode === "week") {
    const start = addDays(anchor, -((date.getUTCDay() + 6) % 7));
    return [start, addDays(start, 6)];
  }
  const start = `${anchor.slice(0, 7)}-01`;
  const next = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1));
  return [start, addDays(next.toISOString().slice(0, 10), -1)];
}
export function shiftAnchor(mode: "calendar_month" | "week", anchor: string, direction: number) {
  if (mode === "week") return addDays(anchor, direction * 7);
  const date = new Date(`${anchor.slice(0, 7)}-01T00:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() + direction);
  return date.toISOString().slice(0, 10);
}
export function rangeDays(from: string, to: string) {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000) + 1;
}
export function queryString(query: UsageQuery) {
  return new URLSearchParams(Object.entries(query).filter(([, value]) => value !== undefined) as [string, string][]).toString();
}
