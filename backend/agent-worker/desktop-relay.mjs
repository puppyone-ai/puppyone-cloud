/** Backward-compatible entrypoint kept for control-plane rolling upgrades.
 * See backend/src/platform/sandbox/port.py (`STREAM_COMMANDS["screen"]`). */
import './screen/relay.mjs';
