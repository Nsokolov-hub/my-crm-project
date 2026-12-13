from sqlalchemy.orm import Session

from app.core.models import User
from app.core.security import check_request, require_permission


def check_procurement(db: Session, user: User, request_id: str) -> None:
    check_request(db, user, request_id)
    require_permission(db, user, 'catalog.read')
    require_permission(db, user, 'finance.purchase.read', request_id)
    require_permission(db, user, 'quotes.write', request_id)
