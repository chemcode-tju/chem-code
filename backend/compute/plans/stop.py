"""Stop only the calculation nodes recorded in one conversation plan."""

from uuid import UUID

from pydantic import BaseModel


class PlanStop(BaseModel):
    plan_id: UUID
