/**
 * Stranger-DM gate: registration. See ./gate.ts for what it decides.
 *
 * Registers the interceptor for every channel the host has registered, so a
 * channel added later through /add-<channel> is covered with no change here.
 * This works only because src/index.ts imports src/channels/index.ts (where
 * channels register) before src/modules/index.ts (which imports this file);
 * keep the import at the end of the modules barrel.
 *
 * Named instances (`telegram-<name>`) get an entry too. It is never consulted,
 * since the seam is keyed by channel type, and every instance's chats carry
 * channel_type `telegram`, which the default instance's entry covers.
 * Coverage therefore rests on each adapter registering its default instance
 * under its channel type, as `cli`, `telegram` and `discord` do. An adapter
 * registered only under some other key would be left uncovered, and the boot
 * log line, which prints registry names, would not reveal it.
 *
 * The seam holds one interceptor per channel type: a later registration
 * replaces an earlier one and logs "Channel-card interceptor overwritten".
 * No other interceptor is registered in this install.
 */
import { getRegisteredChannelNames } from '../../channels/channel-registry.js';
import { log } from '../../log.js';
import { registerChannelCardInterceptor } from '../permissions/channel-approval.js';
import { strangerDmInterceptor } from './gate.js';

/** Channels reachable only from this machine (cli.ts listens on a local Unix socket): they keep the card. */
const LOCAL_CHANNEL_TYPES: ReadonlySet<string> = new Set(['cli']);

const gatedChannels = getRegisteredChannelNames().filter((name) => !LOCAL_CHANNEL_TYPES.has(name));
for (const name of gatedChannels) {
  registerChannelCardInterceptor(name, strangerDmInterceptor);
}
log.info('Stranger-DM gate registered', { channels: gatedChannels });
