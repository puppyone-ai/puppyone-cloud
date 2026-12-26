"""Public discovery contains no credentials, internal topology or vendor identifiers."""

from src.config import Settings


def describe_deployment(config: Settings) -> dict:
    api = config.PUBLIC_URL.rstrip("/")
    return {
        "schemaVersion": 1,
        "apiBase": f"{api}/api/v1" if api else None,
        "webOrigin": config.FRONTEND_URL.rstrip("/") or None,
        "capabilities": {
            "personalComputers": config.HOST_DEVICES_ENABLED,
            "cloudComputers": config.CLOUD_COMPUTE_ENABLED,
            "billing": config.BILLING_UI_ENABLED,
            "inference": "managed"
            if config.MANAGED_AI_ENABLED
            else "operator"
            if config.OPERATOR_AI_MODEL
            else "native",
            "screenRelay": bool(
                (config.CLOUD_SCREEN_CF_TURN_KEY_ID and config.CLOUD_SCREEN_CF_TURN_API_TOKEN)
                or (
                    config.CLOUD_SCREEN_TURN_SECRET
                    and (config.CLOUD_SCREEN_TURN_URLS or config.CLOUD_SCREEN_TURN_REGIONAL_URLS)
                )
            ),
        },
    }
