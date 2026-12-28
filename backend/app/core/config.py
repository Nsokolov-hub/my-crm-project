from pathlib import Path

from pydantic import Field, SecretStr
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file='.env', extra='ignore')
    database_url: str = 'postgresql+psycopg://crm:crm@127.0.0.1:54329/crm'
    environment: str = 'development'
    secret_key: str = 'development-only-change-before-deployment-32-chars'
    storage_dir: Path = Path('.runtime/files')
    max_file_size: int = 25 * 1024 * 1024
    session_hours: int = 12
    # Failed sign-ins are limited per account and, with a higher threshold, per client address,
    # so one person's typos cannot lock out a whole office behind the same proxy or NAT.
    login_window_minutes: int = 15
    login_identity_attempts: int = 10
    login_ip_attempts: int = 50
    allowed_origins: str = 'http://localhost:5173,http://127.0.0.1:5173,http://localhost:8080,http://127.0.0.1:8080'
    company_timezone: str = 'Europe/Moscow'
    procurement_report_enabled: bool = True
    procurement_report_day: int = Field(default=1, ge=1, le=28)
    procurement_report_hour: int = Field(default=9, ge=0, le=23)
    clamav_host: str = '127.0.0.1'
    clamav_port: int = 3310
    require_mfa: bool = False
    crm_turn_urls: str = ''
    crm_turn_secret: str = ''
    crm_chat_auditor_ids: str = ''
    crm_push_vapid_private_key: str = ''
    crm_push_vapid_subject: str = ''
    # Role passwords are read only by app.core.init_roles; there are deliberately no defaults.
    crm_api_password: str = ''
    crm_backup_password: str = ''
    smtp_host: str = ''
    smtp_port: int = 587
    smtp_user: str = ''
    smtp_password: str = ''
    smtp_from: str = ''
    smtp_starttls: bool = True
    crm_personal_smtp_hosts: str = 'smtp.yandex.ru,smtp.mail.ru,smtp.gmail.com'
    # Site integration (docs/site-integration.md): addresses the site server calls from, comma-separated
    # IPs or CIDR ranges. Empty means any address in development; production then refuses every call.
    site_integration_allowed_ips: str = ''
    # A signed site request is accepted this many seconds around its timestamp, which stops replays.
    site_integration_max_skew_seconds: int = 300
    # Flow F2: events of the CRM to the site (stages, site requests, published nomenclature, manufacturers).
    # The address of the site's endpoint, e.g. https://www.ogk-chem.ru/api/v1/crm/events, and the HMAC key the
    # site checks them with (CRM_EVENTS_SECRET of the site). Empty — no events are queued.
    site_events_url: str = ''
    site_events_secret: str = ''
    # Private OpenAI-compatible inference service for the procurement assistant.
    crm_ai_manager_ids: str = ''
    crm_ai_base_url: str = ''
    crm_ai_api_key: SecretStr = SecretStr('')
    crm_ai_model: str = 'qwen-vl'
    crm_ai_chat_timeout: int = 120
    crm_ai_document_max_bytes: int = Field(default=50 * 1024 * 1024, ge=1024, le=50 * 1024 * 1024)
    crm_ai_document_max_files: int = Field(default=10, ge=1, le=10)
    crm_ai_chat_parallelism: int = Field(default=4, ge=1, le=5)

    def verify(self) -> None:
        if self.environment == 'production':
            if len(self.secret_key) < 32 or self.secret_key.startswith('development'):
                raise RuntimeError('Production SECRET_KEY must be independently generated')
            if not self.database_url.startswith('postgresql'):
                raise RuntimeError('Production requires PostgreSQL')
            if any(placeholder in self.database_url for placeholder in ('crm_api_password', 'replace-with')):
                raise RuntimeError('Production DATABASE_URL still uses a default or example password')
            self.require_mfa = True


settings = Settings()
settings.verify()
