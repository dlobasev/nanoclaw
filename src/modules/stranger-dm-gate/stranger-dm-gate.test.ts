/**
 * Stranger-DM gate, end to end through requestChannelApproval:
 *  - a stranger's DM gets no card, no pending row, no users row, no denied_at
 *  - a role holder or agent-group member still gets the card, whichever
 *    payload shape carries the sender (flat senderId or Chat SDK author.userId)
 *  - group mentions keep the card
 *  - every registered channel is covered except the local CLI
 */
import fs from 'fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { initTestDb, closeDb, getDb, runMigrations } from '../../db/index.js';
import { createAgentGroup } from '../../db/agent-groups.js';
import { createMessagingGroup, getMessagingGroup } from '../../db/messaging-groups.js';
import { registerChannelAdapter } from '../../channels/channel-registry.js';
import type { InboundEvent } from '../../channels/adapter.js';
import type { MessagingGroup } from '../../types.js';
import { addMember } from '../permissions/db/agent-group-members.js';
import { getUser, upsertUser } from '../permissions/db/users.js';
import { grantRole } from '../permissions/db/user-roles.js';

vi.mock('../../container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
}));

const deliverMock = vi.fn().mockResolvedValue('plat-msg-id');
vi.mock('../../delivery.js', () => ({
  getDeliveryAdapter: () => ({ deliver: deliverMock }),
}));

vi.mock('../permissions/user-dm.js', () => ({
  ensureUserDm: vi.fn(async (userId: string) => {
    const { getDb } = await import('../../db/connection.js');
    return getDb().get(
      `SELECT mg.* FROM messaging_groups mg
           JOIN user_dms ud ON ud.messaging_group_id = mg.id
          WHERE ud.user_id = ?`,
      userId,
    );
  }),
}));

vi.mock('../../config.js', async () => {
  const actual = await vi.importActual('../../config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-test-stranger-dm-gate' };
});

const TEST_DIR = '/tmp/nanoclaw-test-stranger-dm-gate';

function now(): string {
  return new Date().toISOString();
}

beforeAll(async () => {
  // Channels register before the modules barrel loads, as in src/index.ts.
  for (const name of ['telegram', 'discord', 'cli']) {
    registerChannelAdapter(name, { factory: () => null });
  }
  await import('./index.js');
});

beforeEach(async () => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  const db = await initTestDb();
  await runMigrations(db);

  await createAgentGroup({ id: 'ag-1', name: 'Andy', folder: 'andy', agent_provider: null, created_at: now() });

  await upsertUser({ id: 'telegram:owner', kind: 'telegram', display_name: 'Owner', created_at: now() });
  await grantRole({
    user_id: 'telegram:owner',
    role: 'owner',
    agent_group_id: null,
    granted_by: null,
    granted_at: now(),
  });
  await createMessagingGroup({
    id: 'mg-dm-owner',
    channel_type: 'telegram',
    platform_id: 'dm-owner',
    name: 'Owner DM',
    is_group: 0,
    unknown_sender_policy: 'public',
    created_at: now(),
  });
  await getDb().run(
    `INSERT INTO user_dms (user_id, channel_type, messaging_group_id, resolved_at) VALUES (?, ?, ?, ?)`,
    'telegram:owner',
    'telegram',
    'mg-dm-owner',
    now(),
  );

  deliverMock.mockClear();
});

afterEach(async () => {
  await closeDb();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
});

async function unwiredChat(id: string, channelType: string, isGroup: boolean): Promise<MessagingGroup> {
  const mg: MessagingGroup = {
    id,
    channel_type: channelType,
    platform_id: `chat-${id}`,
    instance: channelType,
    name: null,
    is_group: isGroup ? 1 : 0,
    unknown_sender_policy: 'request_approval',
    created_at: now(),
  };
  await createMessagingGroup(mg);
  return mg;
}

function inbound(mg: MessagingGroup, content: Record<string, unknown>): InboundEvent {
  return {
    channelType: mg.channel_type,
    platformId: mg.platform_id,
    threadId: null,
    message: {
      id: `msg-${Math.random().toString(36).slice(2, 8)}`,
      kind: 'chat',
      timestamp: now(),
      isMention: true,
      isGroup: mg.is_group === 1,
      content: JSON.stringify({ text: 'hi', ...content }),
    },
  };
}

/** Flat shape (native adapters). */
function fromSenderId(handle: string): Record<string, unknown> {
  return { senderId: handle, senderName: 'Someone' };
}

/** Chat SDK shape before the bridge projects the flat fields. */
function fromAuthor(handle: string): Record<string, unknown> {
  return { author: { userId: handle, fullName: 'Someone' } };
}

async function escalate(mg: MessagingGroup, content: Record<string, unknown>): Promise<void> {
  const { requestChannelApproval } = await import('../permissions/channel-approval.js');
  await requestChannelApproval({ messagingGroupId: mg.id, event: inbound(mg, content) });
}

async function pendingCount(): Promise<number> {
  return (await getDb().get<{ c: number }>('SELECT COUNT(*) AS c FROM pending_channel_approvals'))!.c;
}

describe('stranger-DM gate', () => {
  it("drops a stranger's DM: no card, no pending row, no users row, chat not denied", async () => {
    const mg = await unwiredChat('mg-stranger', 'telegram', false);
    await escalate(mg, fromSenderId('stranger'));

    expect(deliverMock).not.toHaveBeenCalled();
    expect(await pendingCount()).toBe(0);
    expect(await getUser('telegram:stranger')).toBeUndefined();
    expect((await getMessagingGroup(mg.id))?.denied_at ?? null).toBeNull();
  });

  it('drops a DM whose sender cannot be read', async () => {
    const mg = await unwiredChat('mg-anon', 'telegram', false);
    await escalate(mg, {});

    expect(deliverMock).not.toHaveBeenCalled();
    expect(await pendingCount()).toBe(0);
  });

  it('drops a DM whose payload is not JSON', async () => {
    const mg = await unwiredChat('mg-garbled', 'telegram', false);
    const { requestChannelApproval } = await import('../permissions/channel-approval.js');
    const event = inbound(mg, {});
    await requestChannelApproval({
      messagingGroupId: mg.id,
      event: { ...event, message: { ...event.message, content: 'not json' } },
    });

    expect(deliverMock).not.toHaveBeenCalled();
    expect(await pendingCount()).toBe(0);
  });

  it('keeps the card for an agent-group member (flat senderId)', async () => {
    await upsertUser({ id: 'telegram:member', kind: 'telegram', display_name: null, created_at: now() });
    await addMember({ user_id: 'telegram:member', agent_group_id: 'ag-1', added_by: null, added_at: now() });
    const mg = await unwiredChat('mg-member', 'telegram', false);
    await escalate(mg, fromSenderId('member'));

    expect(deliverMock).toHaveBeenCalledTimes(1);
    expect(await pendingCount()).toBe(1);
  });

  it('keeps the card for an agent-group member (Chat SDK author.userId)', async () => {
    await upsertUser({ id: 'telegram:member', kind: 'telegram', display_name: null, created_at: now() });
    await addMember({ user_id: 'telegram:member', agent_group_id: 'ag-1', added_by: null, added_at: now() });
    const mg = await unwiredChat('mg-member-sdk', 'telegram', false);
    await escalate(mg, fromAuthor('member'));

    expect(deliverMock).toHaveBeenCalledTimes(1);
    expect(await pendingCount()).toBe(1);
  });

  it('keeps the card for a scoped admin', async () => {
    await upsertUser({ id: 'telegram:admin', kind: 'telegram', display_name: null, created_at: now() });
    await grantRole({
      user_id: 'telegram:admin',
      role: 'admin',
      agent_group_id: 'ag-1',
      granted_by: null,
      granted_at: now(),
    });
    const mg = await unwiredChat('mg-admin', 'telegram', false);
    await escalate(mg, fromSenderId('admin'));

    expect(deliverMock).toHaveBeenCalledTimes(1);
    expect(await pendingCount()).toBe(1);
  });

  it("keeps the card for a stranger's mention in a group", async () => {
    const mg = await unwiredChat('mg-group', 'telegram', true);
    await escalate(mg, fromSenderId('stranger'));

    expect(deliverMock).toHaveBeenCalledTimes(1);
    expect(await pendingCount()).toBe(1);
  });

  it("covers every registered channel: a stranger's Discord DM is dropped too", async () => {
    const mg = await unwiredChat('mg-discord', 'discord', false);
    await escalate(mg, fromAuthor('stranger'));

    expect(deliverMock).not.toHaveBeenCalled();
    expect(await pendingCount()).toBe(0);
  });

  it('leaves the local CLI alone', async () => {
    const mg = await unwiredChat('mg-cli', 'cli', false);
    await escalate(mg, fromSenderId('cli:local'));

    expect(deliverMock).toHaveBeenCalledTimes(1);
    expect(await pendingCount()).toBe(1);
  });
});
