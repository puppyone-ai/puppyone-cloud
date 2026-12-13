## 1. Slots
- [x] 1.1 Add `sandbox/platforms/` with Linux available and Windows/macOS reserved
- [x] 1.2 Route the five hardcoded in-machine commands through the guest platform (Linux argv byte-identical)
- [x] 1.3 Add `RuntimeCapabilities.transport` and capability-based `computer_transport()` with `TransportUnavailable`
- [x] 1.4 Per-platform layer scripts in `provisioning/layers.py` and `agent-worker/layers/lock.mjs` (lock unchanged)
- [x] 1.5 Catalog rule 9: enabled offerings only on available guest platforms

## 2. Guards and docs
- [x] 2.1 Provider contract test over every registered adapter
- [x] 2.2 Architecture test for in-machine runtime paths
- [x] 2.3 `sandbox/providers/README.md`, catalog and transport READMEs, ADR 20 §2.6

## 3. Verification
- [x] 3.1 Sandbox, workspace, agent, access and architecture suites pass
- [x] 3.2 `node layers/lock.mjs --check` passes; old/new placement parity matrix shows 0 differences
