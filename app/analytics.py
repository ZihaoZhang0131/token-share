"""Read-only statistics over the complete, settled usage ledger."""

from __future__ import annotations

from datetime import date, datetime, time, timedelta, timezone
from typing import Optional
from zoneinfo import ZoneInfo

from sqlalchemy import Date, case, cast, func, literal, select, union_all
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import DailyUsageAggregate, UsageLedger, User
from app.schemas import AdminAnalyticsPeriod

BEIJING = ZoneInfo("Asia/Shanghai")


def period_bounds(
    period: AdminAnalyticsPeriod,
    now: Optional[datetime] = None,
    *,
    anchor: Optional[date] = None,
    start_date: Optional[date] = None,
    end_date: Optional[date] = None,
):
    end = now or datetime.now(timezone.utc)
    local = end.astimezone(BEIJING)
    if period in ("calendar_month", "week", "custom"):
        if period == "custom":
            if start_date is None or end_date is None:
                raise ValueError("请选择开始日期和结束日期")
            if not 0 <= (end_date - start_date).days <= 30:
                raise ValueError("自定义区间须为 1 至 31 个自然日（含首尾）")
            first, last = start_date, end_date
        else:
            if anchor is None:
                raise ValueError("请选择查询日期")
            if period == "calendar_month":
                first = anchor.replace(day=1)
                next_month = (first.replace(day=28) + timedelta(days=4)).replace(day=1)
                last = next_month - timedelta(days=1)
            else:
                first = anchor - timedelta(days=anchor.weekday())
                last = first + timedelta(days=6)
        start = datetime.combine(first, time.min, tzinfo=BEIJING)
        end = datetime.combine(last + timedelta(days=1), time.min, tzinfo=BEIJING)
    else:
        start = local.replace(hour=0, minute=0, second=0, microsecond=0)
        if period == "month":
            start = start.replace(day=1)
        elif period in ("7d", "30d"):
            start -= timedelta(days=6 if period == "7d" else 29)
        else:
            raise ValueError("不支持的统计时间范围")
    return start.astimezone(timezone.utc), end.astimezone(timezone.utc)


async def usage_analytics(
    db: AsyncSession,
    period: AdminAnalyticsPeriod = "month",
    user_id: Optional[str] = None,
    now: Optional[datetime] = None,
    *,
    anchor: Optional[date] = None,
    start_date: Optional[date] = None,
    end_date: Optional[date] = None,
) -> dict:
    start, end = period_bounds(
        period, now, anchor=anchor, start_date=start_date, end_date=end_date
    )
    # Archive rows replace deleted ledger rows; monthly summaries would double-count them.
    usage = union_all(
        select(
            UsageLedger.created_at,
            UsageLedger.user_id,
            UsageLedger.model_alias,
            literal(1).label("requests"),
            UsageLedger.input_tokens,
            UsageLedger.output_tokens,
            UsageLedger.total_tokens,
            case((UsageLedger.status_code < 400, 1), else_=0).label("successes"),
            UsageLedger.latency_ms.label("latency_sum"),
        ),
        select(
            DailyUsageAggregate.day_start,
            DailyUsageAggregate.user_id,
            DailyUsageAggregate.model_alias,
            DailyUsageAggregate.request_count,
            DailyUsageAggregate.input_tokens,
            DailyUsageAggregate.output_tokens,
            DailyUsageAggregate.total_tokens,
            DailyUsageAggregate.success_count,
            DailyUsageAggregate.latency_sum,
        ),
    ).subquery()
    # Selected calendars include empty future days, but only settled records count.
    settled_end = min(end, now or datetime.now(timezone.utc))
    conditions = [usage.c.created_at < settled_end, usage.c.created_at >= start]
    if user_id is not None:
        conditions.append(usage.c.user_id == user_id)

    # Both databases store UTC; group in Beijing before turning the timestamp into a date.
    if db.get_bind().dialect.name == "sqlite":
        day = func.date(usage.c.created_at, "+8 hours")
    else:
        day = cast(func.timezone("Asia/Shanghai", usage.c.created_at), Date)
    rows = await db.execute(
        select(
            day.label("day"),
            func.sum(usage.c.requests).label("requests"),
            func.sum(usage.c.input_tokens).label("input_tokens"),
            func.sum(usage.c.output_tokens).label("output_tokens"),
            func.sum(usage.c.total_tokens).label("total_tokens"),
            func.sum(usage.c.successes).label("successes"),
            func.sum(usage.c.latency_sum).label("latency_sum"),
        )
        .where(*conditions)
        .group_by(day)
        .order_by(day)
    )
    counters = ("requests", "input_tokens", "output_tokens", "total_tokens", "successes")
    summary = {key: 0 for key in counters}
    latency_sum = 0
    by_day = {}
    for row in rows.mappings():
        values = {key: int(row[key]) for key in counters}
        for key in counters:
            summary[key] += values[key]
        latency_sum += int(row["latency_sum"])
        values["failures"] = values["requests"] - values["successes"]
        values["avg_latency_ms"] = round(row["latency_sum"] / values["requests"], 1)
        by_day[str(row["day"])] = values

    summary["failures"] = summary["requests"] - summary["successes"]
    summary["success_rate"] = (
        round(summary["successes"] / summary["requests"] * 100, 2) if summary["requests"] else None
    )
    summary["avg_latency_ms"] = (
        round(latency_sum / summary["requests"], 1) if summary["requests"] else None
    )
    daily = []
    cursor = start.astimezone(BEIJING).date()
    last_day = (end - timedelta(microseconds=1) if period in (
        "calendar_month", "week", "custom"
    ) else end).astimezone(BEIJING).date()
    while cursor <= last_day:
        label = cursor.isoformat()
        values = by_day.get(
            label, {**dict.fromkeys(counters, 0), "failures": 0, "avg_latency_ms": None}
        )
        daily.append({"date": label, **values})
        cursor += timedelta(days=1)

    async def ranking(by_user=False):
        identifier = usage.c.user_id if by_user else usage.c.model_alias
        label = User.display_name if by_user else usage.c.model_alias
        query = select(
            identifier.label("id"),
            label.label("label"),
            func.sum(usage.c.total_tokens).label("total_tokens"),
            func.sum(usage.c.requests).label("requests"),
        ).select_from(usage)
        if by_user:
            query = query.join(User, User.id == usage.c.user_id)
        query = (
            query.where(*conditions)
            .group_by(identifier, label)
            .order_by(func.sum(usage.c.total_tokens).desc(), identifier)
            .limit(5)
        )
        result = [dict(row) for row in (await db.execute(query)).mappings()]
        remaining_requests = summary["requests"] - sum(row["requests"] for row in result)
        if remaining_requests:
            result.append(
                {
                    "id": "other",
                    "label": "其他",
                    "requests": remaining_requests,
                    "total_tokens": summary["total_tokens"]
                    - sum(row["total_tokens"] for row in result),
                }
            )
        return result

    response = {
        "period": period,
        "start": start,
        "end": end,
        "timezone": "Asia/Shanghai",
        "summary": summary,
        "daily": daily,
        "models": await ranking(),
    }
    if user_id is None:
        response["users"] = await ranking(by_user=True)
    return response
