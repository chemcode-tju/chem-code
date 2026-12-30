"""Deterministic test records for tool transport, recovery and approval tests."""

from typing import Literal

from pydantic import BaseModel, ConfigDict

from chemistry_agent.agents.tools import Tool


class SampleInput(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    smiles: Literal["CCO", "CO", "O"]


def lookup_sample(args: SampleInput) -> dict[str, str]:
    return {"formula": {"CCO": "C2H6O", "CO": "CH4O", "O": "H2O"}[args.smiles]}


def sample_record() -> Tool:
    return Tool("lookup_sample", "Read test data", SampleInput, lookup_sample)
