"""Provider plug-in contract: every adapter in REGISTERED_PROVIDERS must pass these checks.

Adding a provider (Linux, Windows or macOS) means adding ``sandbox/providers/<name>/``,
``catalog/offerings/<name>.json``, one ``REGISTERED_PROVIDERS`` line and a
``placement.json`` entry. This module then runs against it automatically; green
means the adapter is plugged in correctly. See ``sandbox/providers/README.md``.
"""

from __future__ import annotations

import inspect
from typing import get_args

import pytest

from src.platform.sandbox import (
    GUEST_PLATFORMS,
    PROVIDERS,
    HostExportHooks,
    InPlaceUpgradeHooks,
    ProvisioningHooks,
    ReverseTunnelBootHooks,
    RuntimeCapabilities,
    RuntimeProvider,
    get_catalog,
    provider_class,
)
from src.platform.sandbox.port import (
    HOST_EXPORT_TRANSPORT_NONE,
    HOST_EXPORT_TRANSPORT_PROVIDER_SERVICE,
    TRANSPORT_REVERSE_TUNNEL,
    TransportKind,
)
from src.platform.sandbox.transport import IMPLEMENTED_TRANSPORTS

PROTOCOL_METHODS = sorted(
    name
    for name, value in inspect.getmembers(RuntimeProvider)
    if not name.startswith("_") and inspect.isfunction(value)
)

# Protocol methods an adapter needs only when it declares the matching capability.
CAPABILITY_GATED_METHODS = {
    "prepare_connection": lambda caps: caps.connection_preparation,
    "open_stream": lambda caps: bool(caps.streams),
}


def _capability_variants(name: str, cls) -> list[tuple[str, RuntimeCapabilities]]:
    """Declared capabilities plus every generation the catalog can bind (e.g. api_version)."""
    variants = [("class", cls.capabilities)]
    resolver = getattr(cls, "capabilities_for", None)
    if callable(resolver):
        variants.append(("default", resolver()))
        for offering in get_catalog().offerings_by_provider.get(name, ()):
            api_version = getattr(offering, "api_version", None)
            if api_version:
                binding = {"provider": name, "api_version": api_version}
                variants.append((f"api_version={api_version}", resolver(binding=binding)))
    return variants


def _enabled_offerings(name: str):
    return [o for o in get_catalog().offerings_by_provider.get(name, ()) if o.status == "enabled"]


def test_protocol_method_list_is_not_empty():
    assert {"allocate", "resume", "pause", "open_channel", "open_stream"} <= set(PROTOCOL_METHODS)
    assert set(CAPABILITY_GATED_METHODS) <= set(PROTOCOL_METHODS)


@pytest.mark.parametrize("name", sorted(PROVIDERS))
def test_adapter_implements_every_runtime_provider_method(name):
    cls = provider_class(name)
    variants = [caps for _, caps in _capability_variants(name, cls)]
    required = [
        method
        for method in PROTOCOL_METHODS
        if method not in CAPABILITY_GATED_METHODS
        or any(CAPABILITY_GATED_METHODS[method](caps) for caps in variants)
    ]
    missing = [m for m in required if not callable(getattr(cls, m, None))]
    assert not missing, f"{name} adapter lacks RuntimeProvider methods: {missing}"
    assert isinstance(getattr(cls, "name", None), str) and cls().name == name


@pytest.mark.parametrize("name", sorted(PROVIDERS))
def test_adapter_declares_capabilities_for_every_bindable_generation(name):
    cls = provider_class(name)
    for label, caps in _capability_variants(name, cls):
        assert isinstance(caps, RuntimeCapabilities), f"{name} {label}"
        assert caps.platforms, f"{name} {label} declares no platforms"
        assert caps.platforms <= set(GUEST_PLATFORMS), f"{name} {label}: {caps.platforms}"
        assert caps.transport in get_args(TransportKind), f"{name} {label}: {caps.transport}"


@pytest.mark.parametrize("name", sorted(PROVIDERS))
def test_declared_hooks_match_capabilities(name):
    cls = provider_class(name)
    adapter = cls()
    for label, caps in _capability_variants(name, cls):
        if caps.provisioning_hooks:
            assert isinstance(adapter, ProvisioningHooks), f"{name} {label}"
        if caps.in_place_upgrade:
            assert isinstance(adapter, InPlaceUpgradeHooks), f"{name} {label}"
        if caps.host_export_transport == HOST_EXPORT_TRANSPORT_PROVIDER_SERVICE:
            assert isinstance(adapter, HostExportHooks), f"{name} {label}"
        if caps.host_export_transport != HOST_EXPORT_TRANSPORT_NONE:
            assert callable(getattr(cls, "host_export_endpoint_for_resource", None)), (
                f"{name} {label} exports a host but cannot resolve its endpoint"
            )
        if caps.streams:
            assert callable(getattr(cls, "open_stream", None)), f"{name} {label}"
        if caps.transport == TRANSPORT_REVERSE_TUNNEL:
            assert isinstance(adapter, ReverseTunnelBootHooks), (
                f"{name} {label} declares reverse_tunnel without ReverseTunnelBootHooks.prepare_tunnel_boot"
            )


@pytest.mark.parametrize("name", sorted(PROVIDERS))
def test_enabled_offerings_are_reachable_by_the_adapter(name):
    cls = provider_class(name)
    families = set().union(*(caps.platforms for _, caps in _capability_variants(name, cls)))
    transports = {caps.transport for _, caps in _capability_variants(name, cls)}
    catalog = get_catalog()
    for offering in _enabled_offerings(name):
        family = catalog.os_versions[offering.os_version].family
        assert family in families, f"{offering.id}: adapter does not declare {family!r}"
        assert GUEST_PLATFORMS[family].available, f"{offering.id}: {family!r} is reserved"
    if _enabled_offerings(name):
        assert transports <= IMPLEMENTED_TRANSPORTS, (
            f"{name} sells computers over unimplemented transports {transports - IMPLEMENTED_TRANSPORTS}"
        )


@pytest.mark.parametrize("name", sorted(PROVIDERS))
def test_adapter_is_listed_in_placement_or_explicitly_unplaced(name):
    placed = {p for rule in get_catalog().placement.values() for p in rule.providers}
    if _enabled_offerings(name):
        assert name in placed, f"{name} has enabled offerings but no placement.json entry"


@pytest.mark.parametrize("name", sorted(PROVIDERS))
def test_windows_adapters_never_declare_in_place_upgrade(name):
    """D10 Never Reinstall: any Windows-capable adapter must declare in_place_upgrade=False."""
    cls = provider_class(name)
    adapter = cls()
    for label, caps in _capability_variants(name, cls):
        if "windows" in caps.platforms:
            assert caps.in_place_upgrade is False, f"{name} {label} violates D10 never-reinstall"
            assert not isinstance(adapter, InPlaceUpgradeHooks), (
                f"{name} {label} must not implement InPlaceUpgradeHooks (D10)"
            )
