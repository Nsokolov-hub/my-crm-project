"""Personal SMTP mailboxes, proposal mail templates and delivery history."""

import sqlalchemy as sa

from alembic import op

revision = "b5131040"
down_revision = "b5131039"
branch_labels = None
depends_on = None


def entity_columns():
    return (
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("version", sa.Integer(), nullable=False),
    )


def upgrade():
    op.create_table(
        "personal_mailboxes", *entity_columns(),
        sa.Column("user_id", sa.String(36), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False,
                  unique=True),
        sa.Column("email", sa.String(254), nullable=False),
        sa.Column("smtp_host", sa.String(253), nullable=False),
        sa.Column("smtp_port", sa.Integer(), nullable=False),
        sa.Column("credential", sa.Text(), nullable=False),
    )
    op.create_table(
        "proposal_mail_templates", *entity_columns(),
        sa.Column("user_id", sa.String(36), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
        sa.Column("recipient_key", sa.String(45), nullable=False),
        sa.Column("body", sa.Text(), nullable=False),
        sa.UniqueConstraint("user_id", "recipient_key"),
    )
    op.create_table(
        "proposal_emails", *entity_columns(),
        sa.Column("document_id", sa.String(36), sa.ForeignKey("commercial_documents.id"), nullable=False),
        sa.Column("author_id", sa.String(36), sa.ForeignKey("users.id"), nullable=False),
        sa.Column("mailbox_id", sa.String(36), sa.ForeignKey("personal_mailboxes.id", ondelete="SET NULL")),
        sa.Column("job_id", sa.String(36), sa.ForeignKey("outbox_events.id"), nullable=False, unique=True),
        sa.Column("client_id", sa.String(36), sa.ForeignKey("counterparties.id"), nullable=False),
        sa.Column("contact_id", sa.String(36), sa.ForeignKey("contacts.id")),
        sa.Column("sender", sa.String(254), nullable=False),
        sa.Column("to", sa.String(254), nullable=False),
        sa.Column("subject", sa.String(250), nullable=False),
        sa.Column("body", sa.Text(), nullable=False),
        sa.Column("certificate_ids", sa.JSON(), nullable=False),
    )
    op.create_index("ix_proposal_emails_document_id", "proposal_emails", ["document_id"])


def downgrade():
    op.drop_table("proposal_emails")
    op.drop_table("proposal_mail_templates")
    op.drop_table("personal_mailboxes")
