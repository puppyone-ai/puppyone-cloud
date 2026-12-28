"""One installation-owned route, with no purchase or balance semantics."""

import asyncio
from uuid import uuid4

import anyio

from .contracts import InferenceDone, InferenceError, InferenceFailed, InferenceRun, ModelChunk
from .providers.base import ModelProvider, ProviderRejected
from .schemas import CompletionRequest

MAX_OUTPUT = 4096
CONTEXT = 32768


def operator_catalog(model: str) -> dict:
    return {
        "models": [
            {"id": model, "name": model, "max_output_tokens": MAX_OUTPUT, "context_window": CONTEXT}
        ]
    }


class OperatorInference:
    def __init__(self, model: str, provider: ModelProvider):
        self.model = model
        self.provider = provider

    async def completion(
        self, user_id: str, request_id: str, body: CompletionRequest
    ) -> InferenceRun:
        if body.model != self.model:
            raise InferenceError(400, "ai_model_unavailable", "Select the configured model")
        if (
            body.max_tokens > MAX_OUTPUT
            or len(body.model_dump_json().encode()) + 2048 + body.max_tokens > CONTEXT
        ):
            raise InferenceError(400, "ai_context_limit", "Conversation exceeds model limits")
        try:
            upstream = await self.provider.open(body, model_id=self.model, user_id=user_id)
        except ProviderRejected:
            raise InferenceError(503, "ai_provider_unavailable", "Model unavailable") from None

        async def stream():
            try:
                async with asyncio.timeout(180):
                    async for event in upstream:
                        if event.frame is not None:
                            yield ModelChunk(event.frame)
                        if event.usage is not None:
                            yield InferenceDone()
                            return
                    raise ValueError("Incomplete response")
            except Exception:
                yield InferenceFailed("ai_interrupted", "The model response was interrupted.")
            finally:
                with anyio.CancelScope(shield=True):
                    await upstream.aclose()

        return InferenceRun(str(uuid4()), stream(), upstream.aclose)
