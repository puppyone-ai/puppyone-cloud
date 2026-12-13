/** Entry of a workspace container without a provider init (local Docker):
 * the file service; the desktop lazy-starts on first entitled Screen/GUI use;
 * optional reverse-tunnel client dials out when boot tunnel credentials are injected. */
import { superviseComputerHost } from './host-supervisor.mjs';
import { superviseFiles } from './workbench-files-supervisor.mjs';
import { screenAutostart, superviseScreen } from './screen/supervisor.mjs';
import { startReverseTunnelClient } from './reverse-tunnel-client.mjs';

await superviseFiles();
superviseComputerHost();
if (
  process.env.PUPPYONE_TUNNEL_URL &&
  (process.env.PUPPYONE_TUNNEL_TOKEN || process.env.PUPPYONE_TUNNEL_CREDENTIAL_FILE)
) {
  const tunnelClient = startReverseTunnelClient();
  const stopTunnel = () => tunnelClient.stop();
  process.once('SIGTERM', stopTunnel);
  process.once('SIGINT', stopTunnel);
}
if (screenAutostart()) await superviseScreen();
