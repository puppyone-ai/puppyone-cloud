## ADDED Requirements

### Requirement: Capability-Driven Sandbox Boundary Without Provider Names in Business Code
Business modules outside `backend/src/platform/sandbox/` and `backend/src/config.py` SHALL query `RuntimeCapabilities`, `ProvisioningHooks`, and centralized sandbox collaboration/transport helpers rather than branching on compute provider names (`fly`, `sprites`, `docker`, `e2b`), provider API modes, provider-specific transport strings (`fly_6pn`, `sprites_internal`), or ad-hoc `getattr` probes against provider-private methods.

#### Scenario: Multi-generation provider resolves capabilities per resource
- **WHEN** a caller queries capabilities for a bound computer row or provider runtime
- **THEN** `SpritesRuntimeProvider` reports `topology="single_host"`, `custom_images=False`, `provisioning_hooks=True`, `host_export_transport="none"`, and `keep_awake="in_machine"` for Sprites v1 resources, and `topology="host_and_agents"`, `custom_images=True`, `provisioning_hooks=False`, `host_export_transport="provider_service"`, and `keep_awake="api"` for Sprites v2 resources
- **AND** `FlyRuntimeProvider`, `DockerRuntimeProvider`, and `E2BRuntimeProvider` each declare their exact capability values.

#### Scenario: Architecture test blocks provider-name leakage in business modules
- **WHEN** the architecture test suite runs against `backend/src/platform/` excluding `sandbox/`
- **THEN** any provider-name branch, provider-specific mode literal (`fly_host_export`, `sprites_internal`, `fly_6pn`), or direct import of `src.platform.sandbox.providers` fails the test
- **AND** existing persisted database values (`collaboration_mode = 'fly_host_export'`) and mount receipt strings remain unchanged via constants owned solely inside `sandbox/`.

### Requirement: Declarative JSON Computer Catalog With Startup Validation
The system SHALL store Cloud Computer profiles, OS versions, provider offerings, and placement policies as JSON data under `backend/src/platform/sandbox/catalog/`, load them into typed objects via `loader.py`, and validate all cross-references at startup and in automated tests while preserving exact image resolution parity with existing environment-variable configuration.

#### Scenario: Catalog cross-reference validation fails fast on broken references
- **WHEN** `sandbox/catalog/loader.py` loads `profiles.json`, `os_versions.json`, `offerings/*.json`, and `placement.json`
- **THEN** it verifies every offering references a registered provider and known OS version, uses an architecture supported by that OS version, never enables a `retired` OS version, ensures every `available` OS version has at least one enabled offering or explicit unavailable marker, and verifies every active OS family has provisioning layer scripts (`platforms` defaulting to `["linux"]` in `layer.json`).

#### Scenario: Transitional image resolution matches existing artifacts identically
- **WHEN** `profile_artifact` or `catalog` resolves an offering image across every `(profile, provider, sprites_api_mode)` combination
- **THEN** the resulting artifact string matches the pre-refactor `profile_artifact` / `configured_artifact` result identically
- **AND** `agent-worker/sandbox-profiles.json` remains in exact agreement with `profiles.json`.

### Requirement: Placement Layer and Additive Binding Metadata
The system SHALL select compute offerings for new and explicitly upgraded Cloud Computers through `backend/src/platform/sandbox/placement/`, writing additive metadata (`platform`, `os_version`, `arch`, `offering`, `catalog_version`) into `cloud_workbenches.binding` while preserving existing selection semantics and reading legacy bindings without modifying stored database rows.

#### Scenario: New computer binding records five-dimensional metadata with unchanged provider choice
- **WHEN** a new Cloud Computer or explicit profile upgrade builds its binding under current deployment configuration
- **THEN** the placement layer selects the exact same provider, profile, and artifact as before (including project-host affinity and `CLOUD_AGENT_EXISTING_SANDBOX_PROVIDERS`)
- **AND** the binding additionally records `platform`, `os_version`, `arch`, `offering`, and `catalog_version`.

#### Scenario: Legacy bindings remain readable without database mutation
- **WHEN** the backend reads a persisted binding that lacks `platform`, `os_version`, `arch`, `offering`, or `catalog_version`
- **THEN** it treats the binding as `platform="linux"` and `os_version="legacy"`
- **AND** it never rewrites or migrates existing database rows.

### Requirement: Computer Transport Abstraction for Control Channels and Byte Streams
The system SHALL route control channels and authenticated byte streams (`screen`, `screen_signal`, `agent_exec`) through `backend/src/platform/sandbox/transport/` via a `ComputerTransport` contract initially implemented by `ProviderExecTransport`, leaving reverse-tunnel transport documented as a future implementation only.

#### Scenario: Control channels and streams operate identically through ProviderExecTransport
- **WHEN** `ControlChannel`, `bridge_vnc`, `bridge_signal`, or `PersonalAgentExecBridge` opens a control channel or byte stream to a running Cloud Computer
- **THEN** it obtains the channel or stream via `sandbox.transport` (`ProviderExecTransport`)
- **AND** framing, error handling, connection cleanup, and live Sprites 1 acceptance behavior remain unchanged.
