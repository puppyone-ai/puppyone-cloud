"""Public discovery contains no credentials, internal topology or vendor identifiers."""

from src.config import Settings
from src.shared_types.compute_target import TARGETS


def describe_deployment(config: Settings) -> dict:
    api = config.PUBLIC_URL.rstrip("/")
    # Only advertise a deployment-wide exclusion when no retained target
    # supports the feature. Individual workbenches still check their binding.
    names = config.retained_compute_providers() | {config.configured_compute_provider()}
    targets = [TARGETS[name] for name in names if config.CLOUD_COMPUTE_ENABLED and name in TARGETS]
    return {
        "schemaVersion": 1,
        "apiBase": f"{api}/api/v1" if api else None,
        "webOrigin": config.FRONTEND_URL.rstrip("/") or None,
        "capabilities": {
            "personalComputers": config.HOST_DEVICES_ENABLED,
            "cloudComputers": config.CLOUD_COMPUTE_ENABLED,
            "cloudScreen": any(
                target.screen
                and (
                    not target.screen_image_setting
                    or bool(getattr(config, target.screen_image_setting).strip())
                )
                for target in targets
            )
            and "desktop"
            not in {
                value.strip() for value in config.CLOUD_AGENT_SANDBOX_DISABLED_FEATURES.split(",")
            },
            "isolatedAgents": any(target.export != "none" for target in targets),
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
