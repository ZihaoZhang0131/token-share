"""Keep daily usage totals after request metadata retention."""

import sqlalchemy as sa

from alembic import op

revision = "0004"
down_revision = "0003"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "daily_usage_aggregates",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("day_start", sa.DateTime(timezone=True), nullable=False),
        sa.Column("user_id", sa.String(36), sa.ForeignKey("users.id", ondelete="RESTRICT"),
                  nullable=False),
        sa.Column("model_alias", sa.String(120), nullable=False),
        sa.Column("request_count", sa.Integer(), nullable=False),
        sa.Column("success_count", sa.Integer(), nullable=False),
        sa.Column("input_tokens", sa.Integer(), nullable=False),
        sa.Column("output_tokens", sa.Integer(), nullable=False),
        sa.Column("total_tokens", sa.Integer(), nullable=False),
        sa.Column("latency_sum", sa.Integer(), nullable=False),
        sa.UniqueConstraint("day_start", "user_id", "model_alias", name="uq_daily_usage_scope"),
    )
    op.create_index("ix_daily_usage_day", "daily_usage_aggregates", ["day_start"])


def downgrade():
    op.drop_index("ix_daily_usage_day", table_name="daily_usage_aggregates")
    op.drop_table("daily_usage_aggregates")
