/** Entry of a workspace container without a provider init (local Docker):
 * the file service; the desktop lazy-starts on first entitled Screen/GUI use. */
import { superviseFiles } from './workbench-files-supervisor.mjs';
import { screenAutostart, superviseScreen } from './screen/supervisor.mjs';

await superviseFiles();
if (screenAutostart()) await superviseScreen();
