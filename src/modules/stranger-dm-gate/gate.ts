/**
 * Stranger-DM gate: the decision (registration lives in ./index.ts).
 *
 * Install-specific, trunk-only module. Without it, a direct message from
 * anyone on the internet to any of our bots lands on an unwired chat, and the
 * permissions module sends the owner a "New direct message" card offering to
 * connect that person to an agent. One mistaken tap gives a stranger an
 * agent's workspace, memory and tools.
 *
 * Plugged into the channel-card interceptor seam
 * (src/modules/permissions/channel-approval.ts). In a one-to-one chat the card
 * goes out only when the sender already holds a role (owner/admin, any scope)
 * or a membership in some agent group. Anyone else is dropped without a card.
 * The router has already recorded the message in `dropped_messages`
 * (reason `no_agent_wired`), so `ncl dropped-messages list` still shows it.
 * Group chats and channel @-mentions keep the card.
 *
 * Letting a new person in: the drop log line below carries their user id.
 * Create the user (`ncl users create`; membership references users.id), add
 * them to the agent group they should reach (`ncl members add`), and their
 * next DM brings the card. The gate never sets `messaging_groups.denied_at`,
 * so nothing else needs undoing.
 */
import type { InboundEvent } from '../../channels/adapter.js';
import { getDb } from '../../db/connection.js';
import { log } from '../../log.js';
import type { MessagingGroup } from '../../types.js';
import type { ChannelCardDecision } from '../permissions/channel-approval.js';
import { getUserRoles } from '../permissions/db/user-roles.js';

/**
 * The sender's user id, read the way extractAndUpsertUser in
 * src/modules/permissions/index.ts reads it (senderId, then sender, then the
 * Chat SDK's nested author.userId), but without creating a `users` row for a
 * stranger.
 */
export function senderUserId(event: InboundEvent): string | null {
  let content: Record<string, unknown>;
  try {
    content = JSON.parse(event.message.content) as Record<string, unknown>;
  } catch (err) {
    // Unreadable payload: no sender to vouch for, so the DM is treated as a stranger's.
    if (err instanceof SyntaxError) return null;
    throw err;
  }
  const senderIdField = typeof content.senderId === 'string' ? content.senderId : undefined;
  const senderField = typeof content.sender === 'string' ? content.sender : undefined;
  const author =
    typeof content.author === 'object' && content.author !== null
      ? (content.author as Record<string, unknown>)
      : undefined;
  const authorUserId = typeof author?.userId === 'string' ? author.userId : undefined;

  const rawHandle = senderIdField ?? senderField ?? authorUserId;
  if (!rawHandle) return null;
  return rawHandle.includes(':') ? rawHandle : `${event.channelType}:${rawHandle}`;
}

/** Holds any role (owner/admin, global or scoped) or any agent-group membership. */
async function isKnownUser(userId: string): Promise<boolean> {
  if ((await getUserRoles(userId)).length > 0) return true;
  const membership = await getDb().get('SELECT 1 FROM agent_group_members WHERE user_id = ? LIMIT 1', userId);
  return !!membership;
}

export async function strangerDmInterceptor(mg: MessagingGroup, event: InboundEvent): Promise<ChannelCardDecision> {
  const isGroup = event.message.isGroup ?? mg.is_group === 1;
  if (isGroup) return 'card';

  const userId = senderUserId(event);
  if (userId && (await isKnownUser(userId))) return 'card';

  log.info('Direct message from a stranger dropped without a card', {
    messagingGroupId: mg.id,
    channelType: mg.channel_type,
    platformId: mg.platform_id,
    userId,
  });
  return 'handled';
}
