## MODIFIED Requirements

### Requirement: Sprites workspace provider
The system SHALL support Fly Sprites 2 workspaces through the existing
RuntimeProvider boundary using a single digest-pinned unified OCI image,
per-Project cluster isolation, exact per-Agent internal TCP service grants,
and full binary stream multiplexing (`screen`, `screen_signal`, `agent_exec`)
while leaving all existing Fly Machine Projects frozen and untouched.

#### Scenario: Allocate with pre-start network policy and unified image
- **WHEN** a new Project Host or Personal Agent workspace is allocated on Sprites 2
- **THEN** the provider ensures the Project cluster exists and creates the Sprite
  with `start: false` and the digest-pinned unified OCI image
- **AND** applies the role-appropriate `NetworkPolicy` before first start
- **AND** registers managed services and starts the Sprite with a bounded `keep-awake` lease.

#### Scenario: Full binary stream multiplexing and session cleanup
- **WHEN** the backend opens `screen`, `screen_signal`, or `agent_exec` on a Sprites 2 workspace
- **THEN** `open_stream` returns a `RuntimeStream` backed by raw un-decoded binary
  WebSocket `/exec` frames
- **AND** closing the stream explicitly terminates the remote exec session via
  `POST /exec/{session_id}/kill`.

#### Scenario: Project-scoped provider affinity preserves legacy Fly Projects
- **WHEN** `CLOUD_AGENT_SANDBOX_PROVIDER=sprites` and `CLOUD_AGENT_EXISTING_SANDBOX_PROVIDERS=fly`
- **THEN** new Project Hosts and their member Agent VMs allocate on `sprites`
- **AND** existing Fly Projects and any new member Agent VMs added to those Projects
  remain on `fly` without modifying or deleting any Fly resources.

#### Scenario: Dual-layer host-export authorization and revocation
- **WHEN** a Personal or External Agent Sprite mounts its Project Host's `/workspace/repo`
- **THEN** the backend issues an exact per-Agent `ServiceGrant` targeting the Host's
  internal TCP `workspace` service alongside a Host-pinned Ed25519 SSH key
- **AND** pausing the Agent stops `puppyone-mount` before releasing `keep-awake`
- **AND** removing the member or deleting the Agent revokes both the `ServiceGrant`
  and the Host SSH key.
