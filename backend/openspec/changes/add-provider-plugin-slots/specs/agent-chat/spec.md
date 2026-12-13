## ADDED Requirements

### Requirement: Provider Plug-in Slots for Guest Platform and Transport
The system SHALL resolve in-machine runtime commands from a guest platform chosen by the computer's persisted `binding.platform` (legacy bindings read as Linux), SHALL select the computer transport from the provider adapter's declared `RuntimeCapabilities.transport`, and SHALL refuse to offer computers on an OS family whose guest platform is only reserved.

#### Scenario: Linux computers start the same runtime entries as before
- **WHEN** a workbench channel, shell, Agent worker, shared task or stream relay starts a runtime entry on a computer whose binding has no platform or `platform="linux"`
- **THEN** the argv is byte-identical to the pre-change command (`node /opt/puppyone-agent/<entry>.mjs …`).

#### Scenario: Reserved platform cannot be sold
- **WHEN** the catalog contains an enabled offering whose OS version belongs to a family whose guest platform has `status="reserved"` (Windows or macOS today)
- **THEN** catalog loading fails with an error naming the offering and the reserved platform.

#### Scenario: Reserved transport fails fast
- **WHEN** a provider adapter declares `capabilities.transport="reverse_tunnel"` before that transport is implemented
- **THEN** `computer_transport()` raises `TransportUnavailable` instead of falling back to the provider exec channel.

#### Scenario: Every registered provider satisfies the plug-in contract
- **WHEN** the provider contract test runs over `REGISTERED_PROVIDERS`
- **THEN** each adapter implements every `RuntimeProvider` method its capabilities require, declares capabilities for every generation the catalog can bind, implements the hook protocols its capabilities claim, and only sells offerings on available platforms over implemented transports.
