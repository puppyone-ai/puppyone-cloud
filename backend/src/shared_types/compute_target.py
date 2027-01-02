"""Static deployment traits. Importable during settings validation without loading SDKs."""

from dataclasses import dataclass
from types import MappingProxyType
from typing import Literal


@dataclass(frozen=True)
class Target:
    factory: str
    topology: Literal["single_host", "host_and_agents"] = "host_and_agents"
    export: Literal["provider_service", "none"] = "none"
    screen: bool = False
    screen_image_setting: str | None = None
    engine: Literal["container", "vm"] | None = None
    generation: str | None = None
    bound_image: bool = False
    retained_only: bool = False
    member_switch: str | None = None


TARGETS = MappingProxyType(
    {
        "docker": Target(
            "DockerRuntimeProvider",
            screen=True,
            screen_image_setting="CLOUD_AGENT_DESKTOP_IMAGE",
            engine="container",
        ),
        "e2b": Target("E2BRuntimeProvider"),
        "sprites_v1": Target(
            "SpritesV1Provider",
            screen=True,
            topology="single_host",
            generation="v1",
            bound_image=True,
            retained_only=True,
        ),
        "sprites_v2": Target(
            "SpritesV2Provider",
            screen=True,
            export="provider_service",
            generation="v2",
            bound_image=True,
            retained_only=True,
            member_switch="CLOUD_AGENT_SPRITES_V2_NEW_MEMBERS",
        ),
        "microvm": Target(
            "MicroVMProvider",
            topology="single_host",
            bound_image=True,
            retained_only=True,
            engine="vm",
        ),
        "aliyun_ecs": Target(
            "AliyunEcsProvider",
            topology="single_host",
            screen=True,
            retained_only=True,
        ),
    }
)

SPRITES_TARGETS = frozenset(name for name, spec in TARGETS.items() if name.startswith("sprites_"))


def canonical_target(name: str, legacy_mode: str) -> str:
    """Only deployment defaults may translate an old, unversioned name."""
    return f"sprites_{legacy_mode}" if name == "sprites" else name
