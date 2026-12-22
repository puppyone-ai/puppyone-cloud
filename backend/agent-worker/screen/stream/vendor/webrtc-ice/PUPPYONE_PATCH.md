# TURN permission deadline

Upstream is webrtc-ice 0.17.3, webrtc-rs/webrtc commit `a3c3f4dff44f2c935be3535ae94330770cd50dbd`, directory `ice`. The original crates.io checksum is `637ddc05fdc7d3da6471961433e18511c8544abd19c7519dac0899fde2ff84ec`.

In `src/agent/agent_internal.rs`, a STUN write through a relay has a 1.5 s deadline. The first write may need a TURN CreatePermission round trip. Cancelling the future after 100 ms can discard every reply on a high latency route. Ordinary UDP writes keep their upstream 100 ms limit and TCP behavior is unchanged.

The regression in `src/agent/agent_stun_send_test.rs` checks that a relay write remains pending after 250 ms and still times out. Reevaluate this patch when upgrading ICE.

```sh
cargo test --manifest-path vendor/webrtc-ice/Cargo.toml --lib agent_stun_send_test
```

# Direct connections behind a TUN proxy

In `src/agent/agent_gather.rs`, server reflexive candidates are gathered from every local interface as well as the unspecified address. The unspecified address follows the default route, which a TUN proxy or VPN owns; many of them drop UDP, so upstream finds no public address although the physical interface has one.

In `src/agent/agent_config.rs`, a candidate pair is checked for 10 s instead of 1.4 s before it fails. The two sides start checking a signaling round trip apart, and a stateful firewall drops the first side's checks until the second side sends its own.

The regression in `src/agent/agent_gather_test.rs` checks that every interface gathers.

# Windows reports unreachable peers on receive

In `src/agent/agent_internal.rs`, the receive loop of a candidate continues after `ConnectionReset`. On Windows a UDP socket returns it (WSAECONNRESET, 10054) when an earlier datagram met a closed port, which checking a peer's private addresses does routinely. Upstream ends the loop, and the candidate never hears another packet.

`puppyone-cloud/backend/agent-worker/screen/stream/vendor/webrtc-ice` is a copy of this directory.
