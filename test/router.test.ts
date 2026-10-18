import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';

import { Router, createSendFileMarkerStripper } from '../src/bridge/router.js';
import { DeliveryFinalizationError } from '../src/ilink/client.js';
import { DEFAULT_SETTINGS } from '../src/adapters/base.js';
import type { BridgeConfig } from '../src/config.js';
import type { WeixinMessage } from '../src/ilink/types.js';

function createRouter() {
  const messages: Array<{ uid: string; text: string; options?: { priority?: string; generation?: number } }> = [];
  const starts: string[] = [];
  const stops: string[] = [];
  const recoveries: string[] = [];
  const deliveryEvents: string[] = [];

  const ilink = {
    sendText: async (uid: string, text: string, options?: { priority?: string; generation?: number }) => {
      messages.push({ uid, text, options });
    },
    startTyping: async (uid: string) => {
      starts.push(uid);
      deliveryEvents.push(`start:${uid}`);
      return () => {
        stops.push(uid);
        deliveryEvents.push(`stop:${uid}`);
      };
    },
    recoverPending: async (uid: string) => {
      recoveries.push(uid);
      deliveryEvents.push(`recover:${uid}`);
      return [];
    },
    getDeliveryStatus: () => ({ quota: { generation: 1 }, pending: [], failed: [] }),
    onMessage: () => {},
  };

  const registry = {
    isAvailable: (name: string) => ['claude', 'codex', 'gemini'].includes(name),
    getNameByDisplayName: (displayName: string) => ({ Claude: 'claude', Codex: 'codex', Gemini: 'gemini' }[displayName]),
    getAvailableNames: () => ['claude', 'codex', 'gemini'],
    get: (name: string) => ({
      name,
      displayName: name === 'claude' ? 'Claude' : name === 'codex' ? 'Codex' : 'Gemini',
      capabilities: { sessionResume: false },
    }),
  };

  const state = new Map<string, { defaultTool?: string; sessionIds: Record<string, string> }>();
  const sessions = {
    get: (uid: string) => {
      if (!state.has(uid)) state.set(uid, { defaultTool: '', sessionIds: {} });
      return state.get(uid)!;
    },
    update: (uid: string, partial: { defaultTool?: string }) => Object.assign(sessions.get(uid), partial),
    setSession: () => {},
    clearSession: () => {},
  };

  const config: BridgeConfig = {
    defaultTool: 'gemini',
    maxResponseChunkSize: 2000,
    cliTimeout: 300_000,
    typingInterval: 5000,
    allowedUsers: [],
    allowAllUsers: true,
    workDir: process.cwd(),
    tools: {},
    // Off by default so no test reaches the network through the built-in default
    // provider; tests that want a summary opt in explicitly.
    summarizer: { enabled: false },
  };

  const router = new Router(ilink as any, registry as any, sessions as any, config);
  return {
    router: router as any,
    ilink: ilink as any,
    messages,
    starts,
    stops,
    recoveries,
    deliveryEvents,
    sessions,
  };
}

test('router denies users when neither a whitelist nor public opt-in is configured', async () => {
  const { router, messages } = createRouter();
  router.config.allowedUsers = [];
  router.config.allowAllUsers = false;

  await router.handle(makeMessage('stranger'), 'run command', '');

  assert.equal(messages.length, 0);
});

function makeMessage(uid: string): WeixinMessage {
  return {
    message_id: 1,
    from_user_id: uid,
    to_user_id: 'bot',
    client_id: 'client',
    create_time_ms: Date.now(),
    message_type: 1,
    message_state: 0,
    context_token: 'ctx',
    item_list: [],
  };
}

test('default settings allow up to 100 turns', () => {
  assert.equal(DEFAULT_SETTINGS.maxTurns, 100);
});

test('/reset restores the independent 100-turn default', async () => {
  const { router, sessions } = createRouter();

  await router.handleSlash('u1', '/reset');

  assert.equal((sessions.get('u1') as any).maxTurns, 100);
});

test('getCli prefers @tool in text over quoted footer tool', () => {
  const { router, sessions } = createRouter();
  sessions.update('u1', { defaultTool: 'gemini' });

  const tool = router.getCli('u1', '@codex explain this', 'something\n— Claude | 1.2s');

  assert.equal(tool, 'codex');
});

test('getCli fallback to refText if no @tool mention', () => {
  const { router, sessions } = createRouter();
  sessions.update('u1', { defaultTool: 'gemini' });

  const tool = router.getCli('u1', 'explain this', 'something\n— Claude | 1.2s');

  assert.equal(tool, 'claude');
});

test('pending question resolution follows getCli-selected tool', async () => {
  const { router, sessions } = createRouter();
  sessions.update('u1', { defaultTool: 'gemini' });

  let resolvedAnswer = '';
  router.pendingQuestions.set('u1:codex', {
    resolve: (answer: string) => {
      resolvedAnswer = answer;
    },
    timeout: setTimeout(() => {}, 1000),
    toolName: 'codex',
  });

  let execCalled = false;
  router.exec = async () => {
    execCalled = true;
  };

  await router.handle(makeMessage('u1'), '@codex 2', 'question body\n— Claude | 等待回复');

  assert.equal(resolvedAnswer, '@codex 2');
  assert.equal(execCalled, false);
  assert.equal(router.pendingQuestions.has('u1:codex'), false);
});

test('handle() rejects unknown @tool mention', async () => {
  const { router, messages } = createRouter();

  await router.handle(makeMessage('u1'), '@unknown hello', '');

  assert.ok(messages[0].text.includes('未知终端: @unknown'));
});

test('handle() combines prompt and refText with double newline', async () => {
  const { router } = createRouter();
  let capturedPrompt = '';
  router.exec = async (uid: string, tool: string, prompt: string) => {
    capturedPrompt = prompt;
  };

  await router.handle(makeMessage('u1'), 'explain', 'source code');

  assert.equal(capturedPrompt, 'explain\n\nsource code');
});

test('handle() omits refText in combined prompt if refText is empty', async () => {
  const { router } = createRouter();
  let capturedPrompt = '';
  router.exec = async (uid: string, tool: string, prompt: string) => {
    capturedPrompt = prompt;
  };

  await router.handle(makeMessage('u1'), 'explain', '');

  assert.equal(capturedPrompt, 'explain');
});

test('exact 继续 wraps pending outbox recovery with typing', async () => {
  const { router, ilink, starts, stops, recoveries, deliveryEvents } = createRouter();
  ilink.getDeliveryStatus = () => ({ quota: { generation: 1 }, pending: [{ itemId: 'pending-1' }], failed: [] });
  let execCalled = false;
  router.exec = async () => {
    execCalled = true;
  };

  await router.handle(makeMessage('u1'), '  继续  ', '');

  assert.deepEqual(recoveries, ['u1']);
  assert.deepEqual(starts, ['u1']);
  assert.deepEqual(stops, ['u1']);
  assert.deepEqual(deliveryEvents, ['start:u1', 'recover:u1', 'stop:u1']);
  assert.equal(execCalled, false);
});

test('exact 继续 with an empty outbox reaches the Agent as an ordinary prompt', async () => {
  const { router, starts, recoveries } = createRouter();
  let capturedPrompt = '';
  router.exec = async (_uid: string, _tool: string, prompt: string) => {
    capturedPrompt = prompt;
  };

  await router.handle(makeMessage('u1'), '继续', '');

  assert.deepEqual(starts, []);
  assert.deepEqual(recoveries, ['u1']);
  assert.equal(capturedPrompt, '继续');
});

test('ordinary text still reaches the adapter after recovery is attempted', async () => {
  const { router, recoveries } = createRouter();
  let capturedPrompt = '';
  router.exec = async (_uid: string, _tool: string, prompt: string) => {
    capturedPrompt = prompt;
  };

  await router.handle(makeMessage('u1'), 'new question', '');

  assert.deepEqual(recoveries, ['u1']);
  assert.equal(capturedPrompt, 'new question');
});

test('/status exposes the configured delivery window limit', async () => {
  const { router, messages } = createRouter();
  (router as any).ilink.getDeliveryStatus = () => ({
    quota: { sentItems: 2, remainingItems: 1, maxItemsPerWindow: 3, rateBackoffUntil: 0 },
    pending: [{ itemId: 'pending-1' }],
    failed: [{ itemId: 'failed-1' }],
  });

  await router.handleSlash('u1', '/status');

  assert.match(messages.at(-1)?.text || '', /delivery: pending=1 failed=1 sent=2\/3 remaining=1 ready/);
});

test('handleSlash /model strips accidental /. suffix from model name', async () => {
  const { router, sessions, messages } = createRouter();

  await router.handleSlash('u1', '/model glm-5/.');

  assert.equal((sessions.get('u1') as any).model, 'glm-5');
  assert.equal(messages[messages.length - 1]?.text, 'model → glm-5');
});

test('handleSlash /pi switches the default tool to pi', async () => {
  const { router, sessions, messages } = createRouter();

  await router.handleSlash('u1', '/pi');

  assert.equal((sessions.get('u1') as any).defaultTool, 'pi');
  assert.equal(messages[messages.length - 1]?.text, '→ pi');
});

test('/models is served by the current tool when its adapter implements listModels (pi wiring)', async () => {
  const { router, sessions, messages } = createRouter();
  sessions.update('u1', { defaultTool: 'pi' });
  (router as any).registry.get = () => ({
    name: 'pi',
    displayName: 'Pi',
    capabilities: { sessionResume: true },
    listModels: async () => ['zai/glm-5.3', 'anthropic/claude-opus-4-5'],
  });

  await router.handleSlash('u1', '/models');

  assert.equal(
    messages[messages.length - 1]?.text,
    '可用模型 (2个):\n  1. zai/glm-5.3\n  2. anthropic/claude-opus-4-5\n\n/model 编号或名字 选择模型\n/models update 实时刷新模型列表',
  );
});

test('/mode full is pi-only: stored as full for pi, normalized to auto otherwise', async () => {
  const { router, messages, sessions } = createRouter();

  // Non-pi session (config default gemini): full is silently stored as auto,
  // so other adapters never see a mode they would implicitly downgrade.
  await router.handleSlash('u1', '/mode full');
  assert.equal((sessions.get('u1') as any).mode, 'auto');
  assert.match(messages[messages.length - 1]?.text ?? '', /^AUTO/);

  // Pi session: full is stored as-is and described as delegating to pi settings.
  sessions.update('u2', { defaultTool: 'pi' } as any);
  await router.handleSlash('u2', '/mode full');
  assert.equal((sessions.get('u2') as any).mode, 'full');
  assert.match(messages[messages.length - 1]?.text ?? '', /^FULL/);
});

test('handleSlash /model 默认 resets model only', async () => {
  const { router, sessions, messages } = createRouter();
  sessions.update('u1', { model: 'glm-5', effort: 'low', mode: 'safe' } as any);

  await router.handleSlash('u1', '/model 默认');

  const settings = sessions.get('u1') as any;
  assert.equal(settings.model, '');
  assert.equal(settings.effort, 'low');
  assert.equal(settings.mode, 'safe');
  assert.equal(messages[messages.length - 1]?.text, 'model → 默认');
});

test('splitNormalActivityLines keeps single batch when within boundary', () => {
  const { router } = createRouter();
  const lines = [
    '- Skill: directory-list',
    '- Shell Command: dir "C:\\tmp\\demo"',
    '- Shell Command: ls -la',
  ];

  const batches = (router as any).splitNormalActivityLines(lines);

  assert.equal(Array.isArray(batches), true);
  assert.equal(batches.length, 1);
  assert.deepEqual(batches[0], lines);
});

test('splitNormalActivityLines splits oversized activity into multiple batches', () => {
  const { router } = createRouter();
  const lines = Array.from({ length: 18 }, (_, i) => `- Shell Command: very long command ${i + 1} ${'x'.repeat(80)}`);

  const batches = (router as any).splitNormalActivityLines(lines);

  assert.ok(batches.length > 1);
  assert.deepEqual(batches.flat(), lines);
  for (const batch of batches) {
    assert.ok(batch.length > 0);
  }
});

test('sendNormalActivityBatches waits 5 seconds between oversized batches', async () => {
  const { router, messages } = createRouter();
  const lines = Array.from({ length: 20 }, (_, i) => `- Shell Command: item ${i + 1} ${'y'.repeat(90)}`);
  const delays: number[] = [];
  (router as any).sleep = async (ms: number) => {
    delays.push(ms);
  };

  await (router as any).sendNormalActivityBatches('u1', lines);

  const activityMessages = messages.filter((m) => m.text.startsWith('Activity'));
  assert.ok(activityMessages.length > 1);
  assert.deepEqual(delays, Array(activityMessages.length - 1).fill(5000));
});

test('exec tags streamed answer text as intermediate and tool activity as activity', async () => {
  const { router, sessions, messages } = createRouter();
  sessions.update('u1', { msgMode: 'verbose' } as any);
  (router as any).registry.get = () => ({
    name: 'codex',
    displayName: 'Codex',
    capabilities: { sessionResume: false },
    execute: async (_prompt: string, options: any) => {
      options.onIntermediate({ type: 'text', content: 'answer progress' });
      options.onIntermediate({ type: 'tool_use', content: '- Shell Command: pwd' });
      return { text: 'answer progress', error: false };
    },
  });

  await router.exec('u1', 'codex', 'hello');

  assert.equal(messages.find((message) => message.text === 'answer progress')?.options?.priority, 'intermediate');
  assert.equal(messages.find((message) => message.text.startsWith('Activity'))?.options?.priority, 'activity');
  assert.equal(messages.at(-1)?.options?.priority, 'final');
});

test('compact normal and verbose preserve delivery content order and priorities', async (t) => {
  for (const mode of ['compact', 'normal', 'verbose'] as const) {
    await t.test(mode, async () => {
      const { router, sessions, messages } = createRouter();
      sessions.update('u1', { msgMode: mode } as any);
      (router as any).registry.get = () => ({
        name: 'codex',
        displayName: 'Codex',
        capabilities: { sessionResume: false },
        execute: async (_prompt: string, options: any) => {
          options.onIntermediate?.({ type: 'text', content: 'streamed answer' });
          options.onIntermediate?.({ type: 'tool_use', content: '- Shell Command: pwd' });
          return { text: 'streamed answer', duration: 1_000, error: false };
        },
      });

      await router.exec('u1', 'codex', 'hello', undefined, 7);

      assert.ok(messages.every((message) => message.options?.generation === 7));
      if (mode === 'compact') {
        assert.equal(messages.length, 1);
        assert.equal(messages[0].options?.priority, 'final');
        assert.match(messages[0].text, /^streamed answer/);
        assert.doesNotMatch(messages[0].text, /Activity|后续内容已排队/);
        return;
      }

      assert.equal(messages[0].text, 'streamed answer');
      assert.equal(messages[0].options?.priority, 'intermediate');
      if (mode === 'normal') {
        assert.equal(messages.length, 2);
        assert.equal(messages[1].options?.priority, 'final');
        assert.match(messages[1].text, /^Activity\n- Shell Command: pwd/);
        assert.doesNotMatch(messages[1].text, /streamed answer|后续内容已排队/);
        return;
      }

      assert.equal(messages.length, 3);
      assert.equal(messages[1].text, 'Activity\n- Shell Command: pwd');
      assert.equal(messages[1].options?.priority, 'activity');
      assert.equal(messages[2].options?.priority, 'final');
      assert.doesNotMatch(messages[2].text, /streamed answer|Activity|后续内容已排队/);
    });
  }
});

test('verbose activity flushes within five seconds under continuous tool events for pi and claude', async (t) => {
  for (const tool of ['pi', 'claude']) {
    await t.test(tool, async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const { router, sessions, messages } = createRouter();
      sessions.update('u1', { msgMode: 'verbose' } as any);
      router.registry.get = () => ({
        displayName: tool,
        capabilities: { sessionResume: false },
        execute: async (_prompt: string, { onIntermediate }: any) => {
          onIntermediate({ type: 'tool_use', content: '- read A' });
          t.mock.timers.tick(3000);
          onIntermediate({ type: 'tool_result', content: '  ↳ A result' });
          onIntermediate({ type: 'tool_use', content: '- read B' });
          t.mock.timers.tick(1999);
          await new Promise<void>((resolve) => setImmediate(resolve));
          assert.equal(messages.length, 0);
          t.mock.timers.tick(1);
          await new Promise<void>((resolve) => setImmediate(resolve));
          assert.deepEqual(messages.map((m) => m.text), ['Activity\n- read A\n↳ A result\n- read B']);
          assert.equal(messages[0].options?.priority, 'activity');
          assert.equal(messages[0].options?.generation, 7);

          t.mock.timers.tick(20_000);
          await new Promise<void>((resolve) => setImmediate(resolve));
          assert.equal(messages.length, 1);
          // A result arriving after its call was sent starts a fresh batch.
          onIntermediate({ type: 'tool_result', content: '  ↳ B result' });
          t.mock.timers.tick(4999);
          await new Promise<void>((resolve) => setImmediate(resolve));
          assert.equal(messages.length, 1);
          t.mock.timers.tick(1);
          await new Promise<void>((resolve) => setImmediate(resolve));
          assert.equal(messages[1].text, 'Activity\n↳ B result');
          onIntermediate({ type: 'tool_use', content: '- final tool' });
          return { text: 'done', error: false };
        },
      });

      await router.exec('u1', tool, 'hello', undefined, 7);
      assert.equal(messages[2].text, 'Activity\n- final tool');
      assert.equal(messages[3].options?.priority, 'final');
      t.mock.timers.tick(10_000);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(messages.length, 4);
    });
  }
});

test('visible text and thinking flush activity early and give the next batch a new deadline', async (t) => {
  for (const type of ['text', 'thinking']) {
    await t.test(type, async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const { router, sessions, messages } = createRouter();
      sessions.update('u1', { msgMode: 'verbose', showThoughts: true } as any);
      router.registry.get = () => ({
        displayName: 'Pi',
        capabilities: { sessionResume: false },
        execute: async (_prompt: string, { onIntermediate }: any) => {
          onIntermediate({ type: 'tool_use', content: '- first' });
          t.mock.timers.tick(2000);
          onIntermediate({ type, content: 'progress' });
          onIntermediate({ type: 'tool_use', content: '- second' });
          await new Promise<void>((resolve) => setImmediate(resolve));
          assert.deepEqual(messages.map((m) => m.text), [
            'Activity\n- first', type === 'thinking' ? '💭 progress' : 'progress',
          ]);
          t.mock.timers.tick(3000);
          await new Promise<void>((resolve) => setImmediate(resolve));
          assert.equal(messages.length, 2);
          t.mock.timers.tick(2000);
          await new Promise<void>((resolve) => setImmediate(resolve));
          assert.equal(messages[2].text, 'Activity\n- second');
          return { text: 'done', error: false };
        },
      });
      await router.exec('u1', 'pi', 'hello');
      assert.equal(messages.length, 4);
    });
  }
});

test('hidden thinking does not interrupt the activity deadline', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { router, sessions, messages } = createRouter();
  sessions.update('u1', { msgMode: 'verbose', showThoughts: false } as any);
  router.registry.get = () => ({
    displayName: 'Pi',
    capabilities: { sessionResume: false },
    execute: async (_prompt: string, { onIntermediate }: any) => {
      onIntermediate({ type: 'tool_use', content: '- first' });
      t.mock.timers.tick(3000);
      onIntermediate({ type: 'thinking', content: 'hidden' });
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(messages.length, 0);
      t.mock.timers.tick(2000);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(messages[0].text, 'Activity\n- first');
      return { text: 'done', error: false };
    },
  });
  await router.exec('u1', 'pi', 'hello');
  assert.equal(messages.length, 2);
});

test('cancel drops pending activity even while the adapter is still stopping', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { router, sessions, messages } = createRouter();
  sessions.update('u1', { msgMode: 'verbose' } as any);
  router.registry.get = () => ({
    displayName: 'Pi',
    capabilities: { sessionResume: false },
    execute: async (_prompt: string, { onIntermediate }: any) => {
      onIntermediate({ type: 'tool_use', content: '- pending' });
      router.active.get('u1:pi').abort.abort();
      onIntermediate({ type: 'tool_result', content: 'late result' });
      t.mock.timers.tick(10_000);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(messages.length, 0);
      return { text: 'cancelled', error: true };
    },
  });
  await router.exec('u1', 'pi', 'hello');
  t.mock.timers.tick(10_000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(messages.length, 0);
});

test('failed execution clears activity before waiting for failure delivery', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { router, ilink, sessions, messages } = createRouter();
  sessions.update('u1', { msgMode: 'verbose' } as any);
  const sendText = ilink.sendText;
  ilink.sendText = async (...args: any[]) => {
    await sendText(...args);
    if (args[1].startsWith('失败:')) {
      t.mock.timers.tick(10_000);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  };
  router.registry.get = () => ({
    displayName: 'Pi',
    capabilities: { sessionResume: false },
    execute: async (_prompt: string, { onIntermediate }: any) => {
      onIntermediate({ type: 'tool_use', content: '- pending' });
      throw new Error('adapter failed');
    },
  });
  await router.exec('u1', 'pi', 'hello');
  t.mock.timers.tick(10_000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(messages.map((m) => m.text), ['失败: adapter failed']);
});

test('timed activity batches stay ordered behind a slow send and before the final response', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { router, ilink, sessions, messages } = createRouter();
  sessions.update('u1', { msgMode: 'verbose' } as any);
  let releaseFirst!: () => void;
  const firstSend = new Promise<void>((resolve) => { releaseFirst = resolve; });
  let finishAdapter!: () => void;
  const adapterFinished = new Promise<void>((resolve) => { finishAdapter = resolve; });
  const sendText = ilink.sendText;
  ilink.sendText = async (...args: any[]) => {
    await sendText(...args);
    if (args[1] === 'Activity\n- first') await firstSend;
  };
  router.registry.get = () => ({
    displayName: 'Pi',
    capabilities: { sessionResume: false },
    execute: async (_prompt: string, { onIntermediate }: any) => {
      try {
        onIntermediate({ type: 'tool_use', content: '- first' });
        t.mock.timers.tick(5000);
        await new Promise<void>((resolve) => setImmediate(resolve));
        onIntermediate({ type: 'tool_use', content: '- second' });
        t.mock.timers.tick(5000);
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.deepEqual(messages.map((m) => m.text), ['Activity\n- first']);
        return { text: 'done', error: false };
      } finally {
        finishAdapter();
      }
    },
  });
  const execution = router.exec('u1', 'pi', 'hello');
  try {
    await adapterFinished;
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(messages.length, 1);
  } finally {
    releaseFirst();
  }
  await execution;
  assert.deepEqual(messages.slice(0, 2).map((m) => m.text), ['Activity\n- first', 'Activity\n- second']);
  assert.equal(messages.length, 3);
  assert.equal(messages[2].options?.priority, 'final');
});

test('normal and compact keep activity buffered through five-second intervals', async (t) => {
  for (const msgMode of ['normal', 'compact']) {
    await t.test(msgMode, async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const { router, sessions, messages } = createRouter();
      sessions.update('u1', { msgMode } as any);
      router.registry.get = () => ({
        displayName: 'Pi',
        capabilities: { sessionResume: false },
        execute: async (_prompt: string, { onIntermediate }: any) => {
          onIntermediate?.({ type: 'tool_use', content: '- pending' });
          t.mock.timers.tick(10_000);
          await new Promise<void>((resolve) => setImmediate(resolve));
          assert.equal(messages.length, 0);
          return { text: 'done', error: false };
        },
      });
      await router.exec('u1', 'pi', 'hello');
      assert.equal(messages.length, 1);
      assert.equal(messages[0].text.includes('Activity'), msgMode === 'normal');
    });
  }
});

test('exec does not send a failure bubble after confirmed delivery bookkeeping fails', async () => {
  const { router, ilink } = createRouter();
  const attempts: string[] = [];
  ilink.sendText = async (_uid: string, text: string) => {
    attempts.push(text);
    if (attempts.length === 1) {
      throw new DeliveryFinalizationError('final-1', new Error('quota write failed'));
    }
  };
  (router as any).registry.get = () => ({
    name: 'codex',
    displayName: 'Codex',
    capabilities: { sessionResume: false },
    execute: async () => ({ text: 'already visible result', error: false }),
  });

  await router.exec('u1', 'codex', 'hello');

  assert.equal(attempts.length, 1);
  assert.doesNotMatch(attempts[0], /^失败:/);
});

test('chain does not send a failure bubble after confirmed delivery bookkeeping fails', async () => {
  const { router, ilink } = createRouter();
  const attempts: string[] = [];
  ilink.sendText = async (_uid: string, text: string) => {
    attempts.push(text);
    if (attempts.length === 1) {
      throw new DeliveryFinalizationError('chain-final-1', new Error('outbox ack failed'));
    }
  };
  (router as any).registry.get = (name: string) => ({
    name,
    displayName: name,
    capabilities: { sessionResume: false },
    execute: async () => ({ text: `${name} result`, error: false }),
  });

  await router.chain('u1', 'codex', 'gemini', 'hello');

  assert.equal(attempts.length, 1);
  assert.doesNotMatch(attempts[0], /^链式调用失败:/);
});

test('confirmed thinking bookkeeping failure does not suppress the final answer', async () => {
  const { router, ilink, sessions } = createRouter();
  sessions.update('u1', { msgMode: 'compact', showThoughts: true } as any);
  const attempts: string[] = [];
  ilink.sendText = async (_uid: string, text: string) => {
    attempts.push(text);
    if (attempts.length === 1) {
      throw new DeliveryFinalizationError('thinking-1', new Error('thinking ack failed'));
    }
  };
  (router as any).registry.get = () => ({
    name: 'codex',
    displayName: 'Codex',
    capabilities: { sessionResume: false },
    execute: async () => ({ text: 'actual final answer', thinking: 'visible thinking', error: false }),
  });

  await router.exec('u1', 'codex', 'hello');

  assert.equal(attempts.length, 2);
  assert.match(attempts[0], /visible thinking/);
  assert.match(attempts[1], /actual final answer/);
  assert.doesNotMatch(attempts[1], /^失败:/);
});

test('handle snapshots task generation before awaiting outbox recovery', async () => {
  const { router, ilink, messages } = createRouter();
  let generation = 1;
  let finishRecovery!: () => void;
  ilink.getDeliveryStatus = () => ({ quota: { generation } });
  ilink.recoverPending = () => new Promise<void>((resolve) => {
    finishRecovery = resolve;
  });
  (router as any).registry.get = () => ({
    name: 'codex',
    displayName: 'Codex',
    capabilities: { sessionResume: false },
    execute: async () => ({ text: 'older final', error: false }),
  });

  const handling = router.handle(makeMessage('u1'), '@codex older task', '');
  generation = 2;
  finishRecovery();
  await handling;

  assert.equal(messages.at(-1)?.options?.generation, 1);
});

test('exec sanitizes stale malformed model before adapter execution', async () => {
  const { router, sessions } = createRouter();
  const capturedModels: string[] = [];

  (router as any).registry.get = (_name: string) => ({
    name: 'opencode',
    displayName: 'OpenCode',
    capabilities: { sessionResume: false },
    execute: async (_prompt: string, opts: any) => {
      capturedModels.push(opts.settings.model);
      return { text: 'ok', error: false };
    },
  });

  sessions.update('u1', { model: 'glm-5/.' } as any);
  await router.exec('u1', 'opencode', 'hello');

  assert.equal(capturedModels[0], 'glm-5');
  assert.equal((sessions.get('u1') as any).model, 'glm-5');
});

test('exec maps stale default-alias model to empty before adapter execution', async () => {
  const { router, sessions } = createRouter();
  const capturedModels: string[] = [];

  (router as any).registry.get = (_name: string) => ({
    name: 'opencode',
    displayName: 'OpenCode',
    capabilities: { sessionResume: false },
    execute: async (_prompt: string, opts: any) => {
      capturedModels.push(opts.settings.model);
      return { text: 'ok', error: false };
    },
  });

  sessions.update('u1', { model: '默认/.' } as any);
  await router.exec('u1', 'opencode', 'hello');

  assert.equal(capturedModels[0], '');
  assert.equal((sessions.get('u1') as any).model, '');
});

// ─── Boolean-toggle confirmations must match the stored value (regression) ───
// Bug: update() mutates the live settings ref, so reading settings.<flag> after update()
// reported the inverted state. These assert the reply text matches what was actually stored.

for (const { cmd, field, on } of [
  { cmd: 'verbose', field: 'verbose', on: 'ON' },
  { cmd: 'search', field: 'search', on: 'ON' },
  { cmd: 'ephemeral', field: 'ephemeral', on: 'ON' },
  { cmd: 'thinking', field: 'thinking', on: 'ON (深度思考)' },
  { cmd: 'bare', field: 'bare', on: 'ON (跳过配置加载)' },
]) {
  test(`/${cmd} toggle reports the value it actually stored (on then off)`, async () => {
    const { router, sessions, messages } = createRouter();

    await router.handleSlash('u1', `/${cmd}`);
    assert.equal((sessions.get('u1') as any)[field], true, `${field} stored true`);
    assert.ok(messages[messages.length - 1].text.includes(on), `reply says ${on}`);

    await router.handleSlash('u1', `/${cmd}`);
    assert.equal((sessions.get('u1') as any)[field], false, `${field} stored false`);
    assert.ok(messages[messages.length - 1].text.includes('OFF'), 'reply says OFF');
  });
}

// ─── SEND_FILE marker stripping (streamed text) ───────────────────────────────
// These markers are injected into every prompt as a hint, so the model emits them
// routinely; anything that reaches WeChat verbatim is a visible bug.

test('stripper removes a marker from streamed text', () => {
  const strip = createSendFileMarkerStripper();
  assert.equal(strip('好的，发给你！\n\n[SEND_FILE: /tmp/report.pdf]'), '好的，发给你！');
});

test('stripper removes several markers in one chunk', () => {
  const strip = createSendFileMarkerStripper();
  assert.equal(
    strip('两个文件：[SEND_FILE: /tmp/a.pdf] 和 [SEND_FILE: /tmp/b.png]'),
    '两个文件： 和',
  );
});

test('stripper yields nothing for a marker-only chunk', () => {
  const strip = createSendFileMarkerStripper();
  assert.equal(strip('[SEND_FILE: /tmp/a.pdf]'), '');
});

test('stripper leaves ordinary bracketed text untouched', () => {
  const strip = createSendFileMarkerStripper();
  assert.equal(strip('见 [附件] 与 [1] 的说明'), '见 [附件] 与 [1] 的说明');
});

test('stripper rejoins a marker split across two chunks', () => {
  const strip = createSendFileMarkerStripper();
  // Neither half may reach the chat: the head is held back, the tail completes it.
  assert.equal(strip('给你：[SEND_FILE: /tmp/re'), '给你：');
  assert.equal(strip('port.pdf] 收好'), '收好');
});

test('stripper drops a marker head whose closing bracket never arrives', () => {
  const strip = createSendFileMarkerStripper();
  assert.equal(strip('结束了 [SEND_FILE: /tmp/re'), '结束了');
});

test('stripper stops buffering an unterminated head past the carry cap', () => {
  const strip = createSendFileMarkerStripper();
  assert.equal(strip(`[SEND_FILE: ${'x'.repeat(300)}`), '');
  // The head was too long to carry, so the next chunk stands on its own rather than
  // being swallowed into an ever-growing buffer.
  assert.equal(strip('正常文本'), '正常文本');
});

test('/context reports unsupported when the adapter has no getContext hook', async () => {
  const { router, sessions, messages } = createRouter();
  sessions.update('u1', { defaultTool: 'gemini' } as any);
  // default registry fake has no getContext
  await router.handleSlash('u1', '/context');
  assert.match(messages[messages.length - 1]?.text ?? '', /不支持会话统计/);
});

test('/context says no active session when pi has not run yet', async () => {
  const { router, sessions, messages } = createRouter();
  sessions.update('u1', { defaultTool: 'pi' } as any);
  (router as any).registry.get = () => ({
    name: 'pi', displayName: 'Pi', capabilities: { sessionResume: true },
    getContext: () => null,
  });
  await router.handleSlash('u1', '/context');
  assert.match(messages[messages.length - 1]?.text ?? '', /没有活跃的 pi 会话/);
});

test('/context renders session window, cumulative tokens/cost and cache hit rate', async () => {
  const { router, sessions, messages } = createRouter();
  sessions.update('u1', { defaultTool: 'pi' } as any);
  (router as any).registry.get = () => ({
    name: 'pi', displayName: 'Pi', capabilities: { sessionResume: true },
    getContext: () => ({
      sessionId: 'abc12345def',
      window: { tokens: 12340, contextWindow: 200000, percent: 6.17 },
      totals: { input: 1_200_000, output: 340_000, cacheRead: 880_000, cacheWrite: 45_000, cost: 1.234 },
      messages: { user: 3, assistant: 7, toolCalls: 12, toolResults: 9 },
    }),
  });
  await router.handleSlash('u1', '/context');
  const text = messages[messages.length - 1]?.text ?? '';
  assert.match(text, /会话统计 \(Pi\)/);
  assert.match(text, /session: abc12345/);
  assert.match(text, /窗口: 12\.3k \/ 200\.0k \(6\.2%\)/);
  assert.match(text, /累计 token: in 1\.2M · out 340\.0k · cacheR 880\.0k · cacheW 45\.0k/);
  assert.match(text, /缓存命中率\(累计\): 41%/);
  assert.match(text, /消息: user 3 \/ asst 7 \/ toolCall 12 \/ toolResult 9/);
});

// ─── /models 编号与 /model 选择 ────────────────────────────────────────────

function createRouterWithModels(models: string[], sync?: () => Promise<string[]>) {
  const ctx = createRouter();
  let calls = 0;
  (ctx.router as any).registry.get = (name: string) => name === 'pi'
    ? {
        name: 'pi',
        displayName: 'Pi',
        capabilities: { sessionResume: true },
        listModels: async () => {
          calls += 1;
          return models;
        },
        ...(sync ? { syncModels: sync } : {}),
      }
    : { name, displayName: name, capabilities: { sessionResume: false } };
  return { ...ctx, calls: () => calls };
}

test('/models numbers the list and marks the current model', async () => {
  const { router, sessions, messages } = createRouterWithModels(['anthropic/opus-4-5', 'zai/glm-5.3']);
  sessions.update('u1', { defaultTool: 'pi', model: 'zai/glm-5.3' } as any);

  await router.handleSlash('u1', '/models');

  const text = messages[messages.length - 1]?.text ?? '';
  assert.match(text, /可用模型 \(2个\)/);
  assert.match(text, / {2}1\. anthropic\/opus-4-5/);
  assert.match(text, /✨ 2. zai\/glm-5\.3/);
  assert.match(text, /\/model 编号或名字 选择模型\n\/models update 实时刷新模型列表/);
});

test('/model <number> resolves against the current list, with no /models first', async () => {
  const { router, sessions, messages } = createRouterWithModels(['a/one', 'b/two']);
  sessions.update('u1', { defaultTool: 'pi' } as any);

  await router.handleSlash('u1', '/model 2');

  assert.equal((sessions.get('u1') as any).model, 'b/two');
  assert.match(messages[messages.length - 1]?.text ?? '', /model → b\/two/);
});

test('/model <number> follows a list that changed since /models was printed', async () => {
  const models = ['a/one', 'b/two'];
  const ctx = createRouter();
  (ctx.router as any).registry.get = (name: string) => name === 'pi'
    ? { name: 'pi', displayName: 'Pi', capabilities: { sessionResume: true }, listModels: async () => models }
    : { name, displayName: name, capabilities: { sessionResume: false } };
  ctx.sessions.update('u1', { defaultTool: 'pi' } as any);

  await ctx.router.handleSlash('u1', '/models');
  models.unshift('c/zero');
  await ctx.router.handleSlash('u1', '/model 2');

  assert.equal((ctx.sessions.get('u1') as any).model, 'a/one');
});

test('/model <number> on a tool without listModels refuses instead of reusing another list', async () => {
  const { router, sessions, messages, calls } = createRouterWithModels(['a/one']);
  sessions.update('u1', { defaultTool: 'pi' } as any);
  await router.handleSlash('u1', '/models');

  sessions.update('u1', { defaultTool: 'codex' } as any);
  await router.handleSlash('u1', '/model 1');

  assert.match(messages[messages.length - 1]?.text ?? '', /不支持编号选择/);
  assert.equal((sessions.get('u1') as any).model, undefined);
  assert.equal(calls(), 1);
});

test('/model without an argument shows the current model and keeps it', async () => {
  const { router, sessions, messages } = createRouterWithModels(['a/one']);
  sessions.update('u1', { defaultTool: 'pi', model: 'a/one' } as any);

  await router.handleSlash('u1', '/model');
  assert.match(messages[messages.length - 1]?.text ?? '', /model → a\/one/);
  assert.equal((sessions.get('u1') as any).model, 'a/one');

  sessions.update('u1', { model: '' } as any);
  await router.handleSlash('u1', '/model');
  assert.match(messages[messages.length - 1]?.text ?? '', /model → 默认（未设置）/);
});

test('/model default resets the model', async () => {
  const { router, sessions, messages } = createRouterWithModels(['a/one']);
  sessions.update('u1', { defaultTool: 'pi', model: 'a/one' } as any);

  await router.handleSlash('u1', '/model default');

  assert.equal((sessions.get('u1') as any).model, '');
  assert.match(messages[messages.length - 1]?.text ?? '', /model → 默认/);
});

test('/model <number> reports the valid range and never sets an unknown index', async () => {
  const { router, sessions, messages } = createRouterWithModels(['a/one', 'b/two']);
  sessions.update('u1', { defaultTool: 'pi', model: 'b/two' } as any);

  await router.handleSlash('u1', '/model 9');

  assert.match(messages[messages.length - 1]?.text ?? '', /无效编号，范围 1-2/);
  assert.equal((sessions.get('u1') as any).model, 'b/two');
});

test('/model <name> still sets the model directly', async () => {
  const { router, sessions, messages } = createRouterWithModels(['a/one']);
  sessions.update('u1', { defaultTool: 'pi' } as any);

  await router.handleSlash('u1', '/model opencode-go/mimo-v2.6-flash');

  assert.equal((sessions.get('u1') as any).model, 'opencode-go/mimo-v2.6-flash');
  assert.match(messages[messages.length - 1]?.text ?? '', /model → opencode-go\/mimo-v2\.6-flash/);
});

test('/models update prints the freshly synced catalog', async () => {
  const { router, sessions, messages } = createRouterWithModels(
    ['a/one'],
    async () => ['a/one', 'b/new'],
  );
  sessions.update('u1', { defaultTool: 'pi', model: 'b/new' } as any);

  await router.handleSlash('u1', '/models update');

  const text = messages[messages.length - 1]?.text ?? '';
  assert.match(text, /可用模型 \(2个\)/);
  assert.match(text, /✨ 2\. b\/new/);
  assert.match(text, /已联网同步模型目录/);
});

test('/models update falls back to the local list when syncing fails', async () => {
  const { router, sessions, messages } = createRouterWithModels(
    ['a/one'],
    async () => { throw new Error('目录同步超时（15 秒）'); },
  );
  sessions.update('u1', { defaultTool: 'pi' } as any);

  await router.handleSlash('u1', '/models update');

  const texts = messages.map((m) => m.text);
  assert.ok(texts.some((t) => /目录同步失败: 目录同步超时（15 秒）/.test(t)));
  assert.ok(texts.some((t) => /1\. a\/one/.test(t) && /以上为本地缓存，未联网更新/.test(t)));
});

test('/models update is refused when the tool has no catalog to sync', async () => {
  const { router, sessions, messages } = createRouterWithModels(['a/one']);
  sessions.update('u1', { defaultTool: 'codex' } as any);

  await router.handleSlash('u1', '/models update');

  assert.match(messages[messages.length - 1]?.text ?? '', /无法同步模型目录/);
});

// ─── /history (pi-only) ─────────────────────────────────────────────────────

test('/history shows the newest 5 replies and pages backwards by entry id', async () => {
  const { router, sessions, messages } = createRouter();
  sessions.update('u1', { defaultTool: 'pi' });
  const queries: Array<{ limit: number; beforeId?: string; sessionId?: string }> = [];
  (router as any).registry.get = () => ({
    name: 'pi',
    displayName: 'Pi',
    capabilities: { sessionResume: true },
    getTextHistory: async (query: any) => {
      queries.push(query);
      return query.beforeId
        ? { items: [{ id: 'e0', time: 0, text: 'oldest reply' }], hasMore: false }
        : {
            items: [
              { id: 'e1', time: 0, text: 'first reply' },
              { id: 'e2', time: 0, text: 'second reply' },
            ],
            hasMore: true,
          };
    },
  });

  (sessions.get('u1') as any).sessionIds.pi = 'ses-1';
  await router.handleSlash('u1', '/history');

  assert.equal(queries[0].limit, 5);
  assert.equal(queries[0].sessionId, 'ses-1');
  assert.equal(queries[0].beforeId, undefined);
  const first = messages[messages.length - 1]?.text ?? '';
  assert.match(first, /^#1\nfirst reply\n\n#2\nsecond reply/);
  assert.match(first, /还有更早的 \| \/history more/);

  await router.handleSlash('u1', '/history more');
  assert.equal(queries[1].beforeId, 'e1');
  const second = messages[messages.length - 1]?.text ?? '';
  assert.match(second, /^#1\noldest reply/);
  assert.match(second, /已到最早/);

  // A fresh /history restarts at the newest page.
  await router.handleSlash('u1', '/history');
  assert.equal(queries[2].beforeId, undefined);
});

test('/history more stops with a notice once nothing older remains', async () => {
  const { router, sessions, messages } = createRouter();
  sessions.update('u1', { defaultTool: 'pi' });
  (router as any).registry.get = () => ({
    name: 'pi',
    displayName: 'Pi',
    capabilities: { sessionResume: true },
    getTextHistory: async (query: any) =>
      query.beforeId
        ? { items: [], hasMore: false }
        : { items: [{ id: 'e1', time: 0, text: 'only reply' }], hasMore: true },
  });

  await router.handleSlash('u1', '/history');
  await router.handleSlash('u1', '/history more');

  assert.equal(messages[messages.length - 1]?.text, '没有更早的正文');
});

test('/history on a tool without the hook says pi only', async () => {
  const { router, messages } = createRouter();

  await router.handleSlash('u1', '/history');

  assert.match(messages[messages.length - 1]?.text ?? '', /目前仅 pi 提供/);
});

test('/history reports read failures instead of an empty page', async () => {
  const { router, sessions, messages } = createRouter();
  sessions.update('u1', { defaultTool: 'pi' });
  (router as any).registry.get = () => ({
    name: 'pi',
    displayName: 'Pi',
    capabilities: { sessionResume: true },
    getTextHistory: async () => { throw new Error('会话文件不存在'); },
  });

  await router.handleSlash('u1', '/history');

  assert.equal(messages[messages.length - 1]?.text, '读取历史失败: 会话文件不存在');
});

test('/new clears the /history cursor so the next call starts from the newest page', async () => {
  const { router, sessions } = createRouter();
  sessions.update('u1', { defaultTool: 'pi' });
  const beforeIds: Array<string | undefined> = [];
  (router as any).registry.get = () => ({
    name: 'pi',
    displayName: 'Pi',
    capabilities: { sessionResume: true },
    getTextHistory: async (query: any) => {
      beforeIds.push(query.beforeId);
      const id = beforeIds.length === 1 ? 'e1' : 'e0';
      return { items: [{ id, time: 0, text: 'reply' }], hasMore: true };
    },
  });

  await router.handleSlash('u1', '/history');
  await router.handleSlash('u1', '/history more');
  await router.handleSlash('u1', '/new');
  await router.handleSlash('u1', '/history');

  assert.deepEqual(beforeIds, [undefined, 'e1', undefined]);
});

// ─── Activity overflow → one summarized page ────────────────

/** Fourteen tool calls: over the 12-line page budget in normal mode. */
const OVERFLOW_CALLS = Array.from({ length: 14 }, (_, i) => `- Shell Command: step ${i + 1}`);

function stubOverflowAdapter(router: any, lines: string[] = OVERFLOW_CALLS): void {
  router.registry.get = () => ({
    name: 'codex',
    displayName: 'Codex',
    capabilities: { sessionResume: false },
    execute: async (_prompt: string, options: any) => {
      for (const content of lines) {
        options.onIntermediate({ type: 'tool_use', content, toolName: 'bash', raw: `{"command":"step"}` });
        options.onIntermediate({ type: 'tool_result', content: '  ↳ Exit: 0', toolName: 'bash', raw: 'ok' });
      }
      return { text: '任务完成', duration: 1_000, error: false };
    },
  });
}

function stubChatApi(responder: () => Response): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => responder()) as typeof fetch;
  return () => { globalThis.fetch = original; };
}

test('an over-page Activity block is summarized into one message instead of batched', async () => {
  const { router, sessions, messages } = createRouter();
  sessions.update('u1', { msgMode: 'normal' } as any);
  router.config.summarizer = { endpoint: 'https://host/v1', model: 'm-1', apiKey: 'k' };
  stubOverflowAdapter(router);
  const restore = stubChatApi(() => new Response(JSON.stringify({
    choices: [{ message: { content: '1. 逐步执行\n小结：完成' } }],
  }), { status: 200 }));

  try {
    await router.exec('u1', 'codex', 'hello');
  } finally {
    restore();
  }

  assert.equal(messages[0].text, '正在整理活动…');
  assert.equal(messages[1].text, 'Activity（摘要）\n1. 逐步执行\n小结：完成');
  assert.equal(messages[1].options?.priority, 'activity');
  assert.equal(messages.length, 3);
  assert.match(messages[2].text, /^任务完成/);
  assert.doesNotMatch(messages[2].text, /Activity/);
  assert.equal(messages.filter((m) => /^Activity \(\d\/\d\)$/.test(m.text)).length, 0);
});

test('with the summarizer off the over-page block keeps the existing batching', async () => {
  const { router, sessions, messages } = createRouter();
  sessions.update('u1', { msgMode: 'normal' } as any);
  stubOverflowAdapter(router);
  (router as any).sleep = async () => {};

  await router.exec('u1', 'codex', 'hello');

  const batches = messages.filter((m) => m.text.startsWith('Activity ('));
  assert.ok(batches.length > 1);
  assert.ok(messages.every((m) => !m.text.includes('摘要服务不可用')));
});

test('a failed summary falls back to batching and says so only once per session', async () => {
  const { router, sessions, messages } = createRouter();
  sessions.update('u1', { msgMode: 'normal' } as any);
  router.config.summarizer = { endpoint: 'https://host/v1', model: 'm-1', apiKey: 'k' };
  stubOverflowAdapter(router);
  (router as any).sleep = async () => {};
  const restore = stubChatApi(() => new Response('{"error":"quota"}', { status: 500 }));

  try {
    await router.exec('u1', 'codex', 'hello');
    await router.exec('u1', 'codex', 'hello again');
  } finally {
    restore();
  }

  const notices = messages.filter((m) => m.text.includes('摘要服务不可用，已改分块'));
  assert.equal(notices.length, 1);
  assert.ok(messages.filter((m) => m.text.startsWith('Activity (')).length > 1);
});

test('/new resets the summarizer notice so a later fallback is reported again', async () => {
  const { router, sessions, messages } = createRouter();
  sessions.update('u1', { msgMode: 'normal' } as any);
  router.config.summarizer = { endpoint: 'https://host/v1', model: 'm-1', apiKey: 'k' };
  stubOverflowAdapter(router);
  (router as any).sleep = async () => {};
  const restore = stubChatApi(() => new Response('nope', { status: 500 }));

  try {
    await router.exec('u1', 'codex', 'hello');
    await router.handleSlash('u1', '/new');
    await router.exec('u1', 'codex', 'hello');
  } finally {
    restore();
  }

  assert.equal(messages.filter((m) => m.text.includes('摘要服务不可用，已改分块')).length, 2);
});

test('/summarizer reports the off switch', async () => {
  const { router, messages } = createRouter();

  await router.handleSlash('u1', '/summarizer');

  const text = messages[messages.length - 1]?.text ?? '';
  assert.match(text, /摘要服务: 已关闭/);
  assert.match(text, /\/summarizer on/);
});

test('/summarizer without a resolvable default says so and keeps batching', async () => {
  const { router, messages } = createRouter();
  router.config.summarizer = undefined;
  const previous = process.env.PI_CODING_AGENT_DIR;
  const emptyDir = mkdtempSync(join(tmpdir(), 'pi-empty-'));
  process.env.PI_CODING_AGENT_DIR = emptyDir;
  try {
    await router.handleSlash('u1', '/summarizer');
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(emptyDir, { recursive: true, force: true });
  }

  const text = messages[messages.length - 1]?.text ?? '';
  assert.match(text, /摘要服务: 不可用/);
  assert.match(text, /opencode-go\|deepseek-v4\.1-flash/);
});

test('/summarizer rejects a malformed argument with the syntax instead of writing config', async () => {
  const { router, messages } = createRouter();

  await router.handleSlash('u1', '/summarizer https://host/v1');

  assert.match(messages[messages.length - 1]?.text ?? '', /格式: \/summarizer/);
  // Nothing written: the config still carries only the off switch from createRouter().
  assert.deepEqual(router.config.summarizer, { enabled: false });
});

test('/summarize is no longer an alias of /compact and answers as unknown', async () => {
  const { router, sessions, messages } = createRouter();
  sessions.update('u1', { defaultTool: 'pi', sessionIds: { pi: 'sess-1' } } as any);
  let cleared = 0;
  (router as any).sessions.clearSession = () => { cleared += 1; };

  await router.handleSlash('u1', '/summarize');

  assert.equal(cleared, 0);
  assert.match(messages[messages.length - 1]?.text ?? '', /未知命令: \/summarize/);
});
