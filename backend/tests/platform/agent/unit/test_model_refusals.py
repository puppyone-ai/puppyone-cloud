"""A model call the billing gateway refuses for credit ends the Run by that name."""

from src.platform.agent.runtime.control.runner import _ai_refusal
from src.platform.billing.gateway import BillingGatewayError


def refused(status, code):
    return BillingGatewayError(status, {"error": {"code": code, "retryable": False}})


def test_out_of_ai_credit_is_named_so_chats_and_desktop_can_say_so():
    assert _ai_refusal(refused(402, "ai_balance_insufficient")) == "ai_balance_insufficient"


def test_anything_else_stays_a_model_failure():
    assert _ai_refusal(refused(402, "ai_rate_limited")) is None
    assert _ai_refusal(refused(500, "ai_balance_insufficient")) is None
    assert _ai_refusal(BillingGatewayError(402, {"error": "no"})) is None
    assert _ai_refusal(ConnectionError("reset")) is None
