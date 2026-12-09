from datetime import date, datetime, timedelta, timezone
from types import SimpleNamespace
from uuid import uuid4

import httpx
import pytest
from fastapi import FastAPI
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.analytics import period_bounds, usage_analytics
from app.api_admin import router as admin_router
from app.api_user import router as user_router
from app.database import Base, get_db
from app.maintenance import run_retention
from app.models import (
    AccessKey,
    DailyUsageAggregate,
    MonthlyUsageAggregate,
    Role,
    UsageLedger,
    User,
    WebSession,
)
from app.security import sha256_text

NOW = datetime(2026, 11, 6, 7, 0, tzinfo=timezone.utc)


@pytest.fixture
async def sessions(tmp_path):
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'analytics.db'}")
    async with engine.begin() as connection:
        await connection.run_sync(Base.metadata.create_all)
    yield async_sessionmaker(engine, expire_on_commit=False)
    await engine.dispose()


async def account(db, role=Role.user, must_change=False):
    tag = uuid4().hex
    user = User(
        email=f"{tag}@example.com",
        display_name=f"用户 {tag[:6]}",
        role=role,
        password_hash="unused",
        must_change_password=must_change,
        monthly_token_limit=1_000_000,
        rpm_limit=100,
        tpm_limit=100_000,
        allowed_models=[],
    )
    db.add(user)
    await db.flush()
    key = AccessKey(
        user_id=user.id,
        name="test",
        prefix=tag[:8],
        secret_hash=tag,
        last4=tag[-4:],
        rpm_limit=100,
        tpm_limit=100_000,
    )
    db.add(key)
    cookie = f"test-{tag}"
    db.add(
        WebSession(
            user_id=user.id,
            token_hash=sha256_text(cookie),
            csrf_token=tag,
            expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
        )
    )
    await db.flush()
    return user, key, cookie


def record(
    user, key, *, at=NOW - timedelta(minutes=1), model="model-a", status=200, tokens=30, latency=100
):
    return UsageLedger(
        request_id=uuid4().hex,
        user_id=user.id,
        access_key_id=key.id,
        model_alias=model,
        input_tokens=tokens // 3,
        output_tokens=tokens - tokens // 3,
        total_tokens=tokens,
        status_code=status,
        latency_ms=latency,
        created_at=at,
    )


@pytest.mark.parametrize(
    "period,now,expected,days",
    [
        ("month", NOW, "2026-10-31T16:00:00+00:00", 6),
        ("7d", NOW, "2026-10-30T16:00:00+00:00", 7),
        ("30d", NOW, "2026-10-07T16:00:00+00:00", 30),
        ("7d", datetime(2027, 1, 1, 0, tzinfo=timezone.utc), "2026-12-25T16:00:00+00:00", 7),
        ("month", datetime(2028, 2, 29, 16, tzinfo=timezone.utc), "2028-02-29T16:00:00+00:00", 1),
    ],
)
async def test_empty_ranges_and_beijing_calendar(sessions, period, now, expected, days):
    start, end = period_bounds(period, now)
    assert start.isoformat() == expected
    assert end == now
    async with sessions() as db:
        data = await usage_analytics(db, period, now=now)
    assert len(data["daily"]) == days
    assert data["summary"]["requests"] == 0
    assert data["summary"]["success_rate"] is None
    assert data["summary"]["avg_latency_ms"] is None
    assert all(row["total_tokens"] == 0 for row in data["daily"])
    assert data["models"] == data["users"] == []


async def test_complete_ledger_aggregates_and_boundary_filtering(sessions):
    start, _ = period_bounds("month", NOW)
    async with sessions() as db:
        user, key, _ = await account(db)
        # More than the UI's old 200-row log limit, split across days and statuses.
        db.add_all([record(user, key, at=start, model="first", tokens=30) for _ in range(205)])
        db.add(
            record(
                user,
                key,
                at=start + timedelta(days=1),
                model="second",
                status=502,
                tokens=60,
                latency=400,
            )
        )
        db.add(record(user, key, at=start - timedelta(microseconds=1), tokens=99999))
        db.add(record(user, key, at=NOW, tokens=99999))
        db.add(record(user, key, at=NOW + timedelta(seconds=1), tokens=99999))
        await db.commit()
        data = await usage_analytics(db, now=NOW)
    summary = data["summary"]
    assert summary == {
        "requests": 206,
        "input_tokens": 2070,
        "output_tokens": 4140,
        "total_tokens": 6210,
        "successes": 205,
        "failures": 1,
        "success_rate": 99.51,
        "avg_latency_ms": 101.5,
    }
    assert data["daily"][0]["date"] == "2026-11-01"
    assert data["daily"][0]["requests"] == 205
    assert data["daily"][1]["failures"] == 1
    assert data["daily"][1]["avg_latency_ms"] == 400
    assert data["daily"][2]["avg_latency_ms"] is None
    assert sum(day["total_tokens"] for day in data["daily"]) == summary["total_tokens"]
    assert sum(item["total_tokens"] for item in data["models"]) == summary["total_tokens"]


async def test_top_five_other_and_user_isolation(sessions):
    async with sessions() as db:
        people = [await account(db) for _ in range(7)]
        for index, (user, key, _) in enumerate(people):
            db.add(record(user, key, model=f"model-{index}", tokens=(index + 1) * 30))
        await db.commit()
        admin = await usage_analytics(db, "7d", now=NOW)
        personal = await usage_analytics(db, "7d", user_id=people[0][0].id, now=NOW)
    for field in ("models", "users"):
        assert len(admin[field]) == 6
        assert admin[field][-1] == {
            "id": "other",
            "label": "其他",
            "total_tokens": 90,
            "requests": 2,
        }
        assert sum(item["total_tokens"] for item in admin[field]) == 840
    assert admin["models"][0]["id"] == "model-6"
    assert personal["summary"]["requests"] == 1
    assert personal["summary"]["total_tokens"] == 30
    assert personal["models"][0]["id"] == "model-0"
    assert "users" not in personal


@pytest.mark.parametrize(
    "period,kwargs,first,last,days",
    [
        ("calendar_month", {"anchor": date(2026, 10, 18)}, "2026-10-01", "2026-10-31", 31),
        ("calendar_month", {"anchor": date(2028, 2, 29)}, "2028-02-01", "2028-02-29", 29),
        ("calendar_month", {"anchor": date(2027, 2, 1)}, "2027-02-01", "2027-02-28", 28),
        ("week", {"anchor": date(2027, 1, 3)}, "2026-12-28", "2027-01-03", 7),
        ("week", {"anchor": date(2026, 11, 2)}, "2026-11-02", "2026-11-08", 7),
        ("custom", {"start_date": date(2025, 12, 31), "end_date": date(2026, 1, 30)},
         "2025-12-31", "2026-01-30", 31),
        ("custom", {"start_date": date(2026, 1, 1), "end_date": date(2026, 1, 1)},
         "2026-01-01", "2026-01-01", 1),
    ],
)
async def test_selected_calendars_include_every_natural_day(sessions, period, kwargs,
                                                            first, last, days):
    async with sessions() as db:
        data = await usage_analytics(db, period, now=NOW, **kwargs)
    assert data["daily"][0]["date"] == first
    assert data["daily"][-1]["date"] == last
    assert len(data["daily"]) == days
    assert data["start"] == datetime.fromisoformat(first + "T00:00:00+08:00")
    assert data["end"] == datetime.fromisoformat(last + "T00:00:00+08:00") + timedelta(days=1)
    assert data["summary"]["requests"] == 0


async def test_custom_boundary_and_beijing_midnight(sessions):
    start = datetime(2025, 12, 30, 16, tzinfo=timezone.utc)
    end = start + timedelta(days=2)
    async with sessions() as db:
        user, key, _ = await account(db)
        db.add_all([
            record(user, key, at=start - timedelta(microseconds=1), tokens=999),
            record(user, key, at=start, tokens=60),
            record(user, key, at=start + timedelta(days=1), tokens=90, status=502, latency=400),
            record(user, key, at=end - timedelta(microseconds=1), tokens=30),
            record(user, key, at=end, tokens=999),
        ])
        await db.commit()
        data = await usage_analytics(db, "custom", now=NOW,
                                     start_date=date(2025, 12, 31), end_date=date(2026, 1, 1))
    assert [row["total_tokens"] for row in data["daily"]] == [60, 120]
    assert data["summary"]["total_tokens"] == 180
    assert data["summary"]["requests"] == 3
    assert data["summary"]["avg_latency_ms"] == 200
    assert sum(row["total_tokens"] for row in data["models"]) == 180
    assert sum(row["total_tokens"] for row in data["users"]) == 180


async def test_current_month_includes_future_days_but_not_unsettled_records(sessions):
    async with sessions() as db:
        user, key, _ = await account(db)
        db.add(record(user, key, tokens=30))
        db.add(record(user, key, at=NOW, tokens=999))
        db.add(record(user, key, at=NOW + timedelta(days=1), tokens=999))
        await db.commit()
        data = await usage_analytics(db, "calendar_month", anchor=date(2026, 11, 1), now=NOW)
    assert len(data["daily"]) == 30
    assert data["daily"][-1]["date"] == "2026-11-30"
    assert data["summary"]["total_tokens"] == 30


async def test_retention_preserves_selected_historical_analytics_and_is_idempotent(
    sessions, monkeypatch
):
    class FixedDatetime(datetime):
        @classmethod
        def now(cls, tz=None):
            return NOW.astimezone(tz)

    monkeypatch.setattr("app.maintenance.datetime", FixedDatetime)
    monkeypatch.setattr("app.maintenance.SessionLocal", sessions)
    monkeypatch.setattr(
        "app.maintenance.get_settings", lambda: SimpleNamespace(log_retention_days=90)
    )
    oldest = datetime(2024, 12, 31, 15, 59, 59, tzinfo=timezone.utc)
    historical = dict(period="custom", start_date=date(2024, 12, 31),
                      end_date=date(2025, 1, 1), now=NOW)
    async with sessions() as db:
        user, key, _ = await account(db)
        other, other_key, _ = await account(db)
        db.add_all([
            record(user, key, at=oldest, tokens=60, model="old-model"),
            record(user, key, at=oldest, tokens=90, model="old-model", status=502, latency=400),
            record(user, key, at=oldest + timedelta(seconds=1), tokens=30, model="old-model"),
            record(other, other_key, at=oldest, tokens=120, model="other-model"),
            record(user, key, tokens=30),
        ])
        await db.commit()
        before = await usage_analytics(db, **historical)
        personal_before = await usage_analytics(db, user_id=user.id, **historical)
        month_before = await usage_analytics(
            db, "calendar_month", anchor=date(2024, 12, 31), now=NOW
        )
        week_before = await usage_analytics(db, "week", anchor=date(2025, 1, 1), now=NOW)

    # One-row batches exercise additive updates to the same daily aggregate.
    result = await run_retention(batch_size=1)
    assert result["request_logs_archived"] == 4
    assert result["old_aggregates_deleted"] > 0
    async with sessions() as db:
        assert await db.scalar(select(func.count(UsageLedger.id))) == 1
        assert await db.scalar(select(func.count(DailyUsageAggregate.id))) == 3
        assert await db.scalar(select(func.count(MonthlyUsageAggregate.id))) == 0
        assert await usage_analytics(db, **historical) == before
        assert await usage_analytics(
            db, "calendar_month", anchor=date(2024, 12, 31), now=NOW
        ) == month_before
        assert await usage_analytics(db, "week", anchor=date(2025, 1, 1), now=NOW) == week_before
        assert await usage_analytics(db, user_id=user.id, **historical) == personal_before
        assert (await usage_analytics(db, "30d", now=NOW))["summary"]["total_tokens"] == 30
    assert (await run_retention(batch_size=1))["request_logs_archived"] == 0
    async with sessions() as db:
        assert await usage_analytics(db, **historical) == before


async def test_analytics_endpoints_permissions_and_contract(sessions, monkeypatch):
    real_bounds = period_bounds
    monkeypatch.setattr(
        "app.analytics.period_bounds",
        lambda period, now=None, **kwargs: real_bounds(period, NOW, **kwargs),
    )
    async with sessions() as db:
        admin, admin_key, admin_cookie = await account(db, Role.admin)
        user, key, user_cookie = await account(db)
        _, _, gated_cookie = await account(db, must_change=True)
        db.add(record(admin, admin_key, tokens=90))
        db.add(record(user, key, tokens=30))
        db.add(record(user, key, at=NOW - timedelta(days=60), tokens=60, model="old-model"))
        await db.commit()

    async def test_db():
        async with sessions() as db:
            yield db

    app = FastAPI()
    app.include_router(admin_router)
    app.include_router(user_router)
    app.dependency_overrides[get_db] = test_db
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        assert (await client.get("/api/me/analytics")).status_code == 401
        assert (await client.get("/api/admin/analytics")).status_code == 401
        client.cookies.set("token_station_session", gated_cookie)
        assert (await client.get("/api/me/analytics")).status_code == 403
        client.cookies.set("token_station_session", user_cookie)
        assert (await client.get("/api/admin/analytics")).status_code == 403
        for period in ("all", "calendar_month", "week", "custom"):
            assert (await client.get(f"/api/me/analytics?period={period}")).status_code == 422
        data = (await client.get("/api/me/analytics")).json()
        assert data["period"] == "month"
        assert data["timezone"] == "Asia/Shanghai"
        assert data["summary"]["total_tokens"] == 30
        assert "users" not in data
        client.cookies.set("token_station_session", admin_cookie)
        data = (await client.get("/api/admin/analytics?period=30d")).json()
        assert data["summary"]["total_tokens"] == 120
        assert len(data["daily"]) == 30
        assert len(data["users"]) == 2
        assert (await client.get("/api/admin/analytics?period=all")).status_code == 422
        response = await client.get("/api/admin/analytics?period=calendar_month&anchor=2026-09-19")
        assert response.status_code == 200
        data = response.json()
        assert len(data["daily"]) == 30
        assert data["daily"][6]["total_tokens"] == 60
        response = await client.get("/api/admin/analytics?period=week&anchor=2026-11-08")
        assert response.status_code == 200
        assert [row["date"] for row in response.json()["daily"]] == [
            f"2026-11-{day:02}" for day in range(2, 9)
        ]
        for first, last in [("2026-10-01", "2026-10-31"), ("2026-10-01", "2026-10-01")]:
            response = await client.get(
                f"/api/admin/analytics?period=custom&start_date={first}&end_date={last}"
            )
            assert response.status_code == 200
        for invalid in [
            "period=custom&start_date=2026-10-01&end_date=2026-11-01",
            "period=custom&start_date=2026-10-02&end_date=2026-10-01",
            "period=custom&start_date=2026-10-01", "period=custom",
            "period=week", "period=calendar_month", "period=week&anchor=invalid",
            "period=calendar_month&anchor=9999-12-01",
            "period=custom&start_date=9999-12-31&end_date=9999-12-31",
        ]:
            assert (await client.get(f"/api/admin/analytics?{invalid}")).status_code == 422
        assert (await client.get("/api/admin/analytics?period=invalid")).status_code == 422
        for period in ("month", "7d", "30d"):
            response = await client.get(f"/api/admin/analytics?period={period}")
            assert response.status_code == 200
            assert response.json()["summary"]["total_tokens"] == 120
