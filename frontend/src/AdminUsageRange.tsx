import { useId, useState } from "react";
import { CalendarDays } from "lucide-react";
import { DayPicker, TZDate, type DateRange } from "react-day-picker";
import { zhCN } from "react-day-picker/locale";
import "react-day-picker/style.css";
import { Button } from "./components";
import { addDays, BEIJING, calendarBounds, dateKey, rangeDays, shiftAnchor, type CalendarMode, type UsageQuery } from "./analyticsDates";

function calendarDate(day: string) {
  const [year, month, date] = day.split("-").map(Number);
  return new TZDate(year, month - 1, date, BEIJING);
}
const modes: { id: CalendarMode; label: string }[] = [
  { id: "calendar_month", label: "按月" }, { id: "week", label: "按周" }, { id: "custom", label: "自定义" }
];

export default function AdminUsageRange({ query, onChange }: { query: UsageQuery; onChange: (query: UsageQuery) => void }) {
  const today = dateKey(new Date());
  const [mode, setMode] = useState<CalendarMode>(() =>
    query.period === "week" || query.period === "custom" ? query.period : "calendar_month"
  );
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<DateRange>();
  const panelId = useId();
  const hintId = useId();
  const anchor = query.anchor ?? today;
  const bounds = calendarBounds(mode === "week" ? "week" : "calendar_month", anchor);
  const pendingStart = draft?.from && !draft.to ? dateKey(draft.from) : undefined;
  const count = draft?.from && draft.to ? rangeDays(dateKey(draft.from), dateKey(draft.to)) : 0;
  const label = mode === "calendar_month" ? `${anchor.slice(0, 4)} 年 ${Number(anchor.slice(5, 7))} 月`
    : mode === "week" ? `${bounds[0]} 至 ${bounds[1]}`
    : query.period === "custom" ? `${query.start_date} 至 ${query.end_date}` : "选择开始和结束日期";

  function closePanel() {
    setOpen(false);
    document.querySelector<HTMLButtonElement>(`[aria-controls="${panelId}"]`)?.focus();
  }
  function chooseMode(next: CalendarMode) {
    setMode(next);
    setOpen(next === "custom");
    if (next !== "custom") onChange({ period: next, anchor });
  }
  function move(direction: number) {
    if (mode === "custom") return;
    onChange({ period: mode, anchor: shiftAnchor(mode, anchor, direction) });
    setOpen(false);
  }
  const calendarProps = {
    locale: zhCN, timeZone: BEIJING, weekStartsOn: 1 as const,
    captionLayout: "dropdown" as const, navLayout: "after" as const,
    startMonth: calendarDate("2000-01-01"), endMonth: calendarDate(`${Number(today.slice(0, 4)) + 10}-12-01`),
    defaultMonth: calendarDate(query.period === "custom" ? query.start_date ?? anchor : anchor),
    showOutsideDays: true,
    labels: { labelNav: () => "日历月份导航", labelPrevious: () => "日历上一月", labelNext: () => "日历下一月", labelMonthDropdown: () => "日历月份", labelYearDropdown: () => "日历年份" }
  };

  return <section className="usage-range" aria-label="管理员日期查询">
    <div className="usage-range-row">
      <div className="period-switch" role="group" aria-label="查询方式">
        {modes.map(item => <button key={item.id} type="button" aria-pressed={mode === item.id} onClick={() => chooseMode(item.id)}>{item.label}</button>)}
      </div>
      <div className={`usage-range-navigation ${mode === "custom" ? "is-custom" : ""}`}>
        {mode !== "custom" && <Button variant="secondary" onClick={() => move(-1)}>上一{mode === "week" ? "周" : "月"}</Button>}
        <Button variant="secondary" className="usage-range-trigger" aria-expanded={open} aria-controls={panelId} onClick={() => setOpen(!open)}><CalendarDays size={16} aria-hidden="true" />{label}</Button>
        {mode !== "custom" && <Button variant="secondary" onClick={() => move(1)}>下一{mode === "week" ? "周" : "月"}</Button>}
      </div>
    </div>
    {open && <div className="usage-calendar-panel" id={panelId} onKeyDown={event => {
      if (event.key === "Escape") closePanel();
    }}>
      <div className="usage-calendar-copy">
        <h3>{mode === "calendar_month" ? "选择自然月" : mode === "week" ? "选择自然周" : "选择自定义区间"}</h3>
        <p id={hintId}>{mode === "calendar_month" ? "点击任意一天，查询它所在月份的每一天。" : mode === "week" ? "点击任意一天，查询它所在的周一至周日。" : "最多 31 个自然日（含首尾）。选定起点后，超出范围的日期不可选。"}</p>
        {mode === "custom" && <>
          <dl className="usage-range-draft"><div><dt>开始日期</dt><dd>{draft?.from ? dateKey(draft.from) : "待选择"}</dd></div><div><dt>结束日期</dt><dd>{draft?.to ? dateKey(draft.to) : "待选择"}</dd></div></dl>
          <p className="usage-range-limit" role="status">{count ? `已选 ${count} 天 / 最多 31 天` : pendingStart ? `可选 ${addDays(pendingStart, -30)} 至 ${addDays(pendingStart, 30)}` : "先选开始日期，再选结束日期；同一天也可查询。"}</p>
          <div className="usage-range-actions"><Button variant="secondary" onClick={() => setDraft(undefined)}>重新选择</Button><Button disabled={!count || count > 31} onClick={() => {
            if (!draft?.from || !draft.to || count < 1 || count > 31) return;
            onChange({ period: "custom", start_date: dateKey(draft.from), end_date: dateKey(draft.to) });
            closePanel();
          }}>查询区间</Button></div>
        </>}
      </div>
      {mode === "custom" ? <DayPicker {...calendarProps} key="custom" mode="range" min={0} max={30} selected={draft} onSelect={(_range, date) => {
          if (!draft?.from || draft.to) { setDraft({ from: date }); return; }
          const first = dateKey(draft.from), last = dateKey(date);
          if (Math.abs(rangeDays(first, last) - 1) > 30) return;
          setDraft(first <= last ? { from: draft.from, to: date } : { from: date, to: draft.from });
        }} aria-describedby={hintId}
        disabled={pendingStart ? [{ before: calendarDate(addDays(pendingStart, -30)) }, { after: calendarDate(addDays(pendingStart, 30)) }] : undefined} />
        : <DayPicker {...calendarProps} key={mode + anchor} mode="single" selected={calendarDate(anchor)}
          modifiersClassNames={{ period: "usage-calendar-period" }}
          modifiers={{ period: { from: calendarDate(bounds[0]), to: calendarDate(bounds[1]) } }}
          onSelect={date => { if (date) { onChange({ period: mode, anchor: dateKey(date) }); closePanel(); } }} aria-describedby={hintId} />}
    </div>}
  </section>;
}
