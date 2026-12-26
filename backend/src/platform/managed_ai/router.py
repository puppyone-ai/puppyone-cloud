import hmac
import re
from uuid import UUID

from fastapi import APIRouter, Depends, Header, HTTPException, Request, Response
from fastapi.responses import JSONResponse
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import ValidationError

from src.config import settings
from src.platform.auth.dependencies import get_current_user
from src.platform.auth.models import CurrentUser
from src.platform.billing.gateway import BillingGatewayError, PuppyPayGateway, get_billing_gateway
from src.platform.managed_ai import model_tokens
from src.platform.managed_ai.contracts import InferenceError
from src.platform.managed_ai.dependencies import get_inference_service
from src.platform.managed_ai.operator import OperatorInference, operator_catalog
from src.platform.managed_ai.protocol import InferenceRoute, log_validation_failure
from src.platform.managed_ai.response import completion_response
from src.platform.managed_ai.schemas import CheckoutRequest, CompletionRequest, TrialClaimRequest
from src.platform.managed_ai.service import ManagedAIService


def require_inference():
    if not settings.OPERATOR_AI_MODEL:
        require_enabled()


def require_enabled():
    if not settings.MANAGED_AI_ENABLED:
        raise HTTPException(404, "Agent credits are not enabled")


def require_person(current: CurrentUser = Depends(get_current_user)):
    if settings.SKIP_AUTH or current.is_anonymous or current.role != "authenticated":
        raise HTTPException(401, "Email sign-in is required for the Agent")
    return current


def require_model_tokens():
    if not model_tokens.enabled():
        raise HTTPException(404, "Model tokens are not enabled")


model_token_bearer = HTTPBearer(auto_error=False)


def require_model_token(
    credentials: HTTPAuthorizationCredentials | None = Depends(model_token_bearer),
) -> str:
    """The account a PuppyOne Host's model token bills; nothing else is accepted."""
    try:
        claims = model_tokens.verify(credentials.credentials if credentials else "")
    except model_tokens.ModelTokenError:
        raise HTTPException(401, "A model token is required", headers={"WWW-Authenticate": "Bearer"}) from None
    if not model_tokens.device_active(claims):
        raise HTTPException(401, "This computer was removed", headers={"WWW-Authenticate": "Bearer"})
    return claims.owner


def key(value: str | None):
    if not value or not re.fullmatch(r"[a-zA-Z0-9_:-]{16,128}", value):
        raise HTTPException(400, "A unique Idempotency-Key of 16 to 128 characters is required")
    return value


async def call(gateway, method, path, **kwargs):
    try:
        return await gateway.request(method, path, **kwargs)
    except BillingGatewayError as error:
        return JSONResponse(error.payload, status_code=error.status_code)


router = APIRouter(prefix="/ai", tags=["desktop-ai"], dependencies=[Depends(require_inference)])
credits_router = APIRouter(dependencies=[Depends(require_enabled)])
inference_router = APIRouter(route_class=InferenceRoute)
internal_router = APIRouter(
    prefix="/internal/ai", tags=["desktop-ai-internal"], dependencies=[Depends(require_enabled)]
)


@router.get("/catalog")
async def catalog(gateway: PuppyPayGateway = Depends(get_billing_gateway)):
    if settings.OPERATOR_AI_MODEL:
        return operator_catalog(settings.OPERATOR_AI_MODEL)
    return await call(gateway, "GET", "/api/v1/ai/catalog")


@credits_router.get("/balance")
async def balance(
    user=Depends(require_person), gateway: PuppyPayGateway = Depends(get_billing_gateway)
):
    return await call(gateway, "GET", "/api/v1/ai/balance", actor_user_id=user.user_id)


@credits_router.get("/host/balance", dependencies=[Depends(require_model_tokens)])
async def host_balance(
    owner: str = Depends(require_model_token),
    gateway: PuppyPayGateway = Depends(get_billing_gateway),
):
    """The balance a PuppyOne Host's model token spends (its owner's)."""
    return await call(gateway, "GET", "/api/v1/ai/balance", actor_user_id=owner)


@credits_router.post("/trial")
async def claim_trial(
    body: TrialClaimRequest,
    user=Depends(require_person),
    gateway: PuppyPayGateway = Depends(get_billing_gateway),
):
    if not user.email:
        raise HTTPException(403, "Email sign-in is required")
    return await call(
        gateway,
        "POST",
        "/api/v1/ai/trial",
        actor_user_id=user.user_id,
        actor_email=user.email,
        body={},
    )


@credits_router.post("/checkouts")
async def checkout(
    body: CheckoutRequest,
    idempotency_key: str | None = Header(default=None),
    user=Depends(require_person),
    gateway: PuppyPayGateway = Depends(get_billing_gateway),
):
    return await call(
        gateway,
        "POST",
        "/api/v1/ai/checkouts",
        actor_user_id=user.user_id,
        actor_email=user.email,
        idempotency_key=key(idempotency_key),
        body=body.model_dump(),
    )


@credits_router.get("/purchases/{purchase_id}")
async def purchase(
    purchase_id: UUID,
    user=Depends(require_person),
    gateway: PuppyPayGateway = Depends(get_billing_gateway),
):
    return await call(
        gateway, "GET", f"/api/v1/ai/purchases/{purchase_id}", actor_user_id=user.user_id
    )


@credits_router.get("/usage/{reservation_id}")
async def usage_receipt(
    reservation_id: UUID,
    user=Depends(require_person),
    gateway: PuppyPayGateway = Depends(get_billing_gateway),
):
    return await call(
        gateway, "GET", f"/api/v1/ai/usage/{reservation_id}", actor_user_id=user.user_id
    )


@router.post("/model-tokens", dependencies=[Depends(require_model_tokens)])
def issue_model_token(response: Response, user=Depends(require_person)):
    """A 15-minute model token for this person's own computer's PuppyOne Host."""
    response.headers["Cache-Control"] = "no-store"
    return model_tokens.mint(user.user_id)


@inference_router.post("/chat/completions")
async def completion(
    request: Request,
    idempotency_key: str | None = Header(default=None),
    user=Depends(require_person),
    service: ManagedAIService | OperatorInference = Depends(get_inference_service),
):
    return await _complete(request, idempotency_key, user.user_id, service)


@inference_router.post("/host/chat/completions", dependencies=[Depends(require_model_tokens)])
async def host_completion(
    request: Request,
    idempotency_key: str | None = Header(default=None),
    owner: str = Depends(require_model_token),
    service: ManagedAIService | OperatorInference = Depends(get_inference_service),
):
    """A PuppyOne Host's completion, billed to the account its model token names."""
    return await _complete(request, idempotency_key, owner, service)


async def _complete(request: Request, idempotency_key: str | None, owner: str, service: ManagedAIService | OperatorInference):
    request_id = key(idempotency_key)
    raw = bytearray()
    async for chunk in request.stream():
        raw.extend(chunk)
        if len(raw) > 512 * 1024:
            raise HTTPException(413, "Agent request is too large")
    try:
        body = CompletionRequest.model_validate_json(raw)
    except ValidationError as error:
        # Validation details may contain private prompts. Do not echo them.
        log_validation_failure(error)
        raise HTTPException(422, "Invalid text/tool inference request") from None
    try:
        return completion_response(await service.completion(owner, request_id, body))
    except (BillingGatewayError, InferenceError) as error:
        return JSONResponse(error.payload, status_code=error.status_code)


router.include_router(credits_router)
router.include_router(inference_router)


@internal_router.get("/generations/{generation_id}")
async def generation(
    generation_id: str,
    user_id: str,
    provider: str = "openrouter",
    provider_account_ref: str = "managed-default",
    x_internal_secret: str = Header(default=""),
    service: ManagedAIService = Depends(get_inference_service),
):
    if not settings.INTERNAL_API_SECRET or not hmac.compare_digest(
        x_internal_secret, settings.INTERNAL_API_SECRET
    ):
        raise HTTPException(403, "Invalid service credential")
    try:
        # Defaults only preserve old Pay Worker requests during a rolling update.
        return await service.recover_usage(
            generation_id, user_id, provider=provider, provider_account_ref=provider_account_ref
        )
    except (BillingGatewayError, InferenceError) as error:
        return JSONResponse(error.payload, status_code=error.status_code)
