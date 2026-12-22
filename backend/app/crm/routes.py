"""CRM endpoints by subdomain; app.main includes this router."""

from fastapi import APIRouter

from . import (
    activities,
    catalogue,
    counterparties,
    manufacturers,
    quotes,
    requests,
    restrictions,
    stock_catalog,
    stock_import,
)

router = APIRouter()
for domain in (catalogue, manufacturers, counterparties, activities, requests, quotes, restrictions, stock_catalog, stock_import):
    router.include_router(domain.router)
