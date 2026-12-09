import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startupCheckFile } from '../src/startup-checks.js';
import { version as chittrVersion } from '../src/version.js';
import { ToolService } from '../src/tools.js';
import { createAdapter } from '../src/adapters/index.js';
import { IsolatedRuntime } from '../src/adapters/isolated.js';
import {
  GrokAdapter,
  grokPermission,
  checkGrokTools,
  grokInitialImageGate,
  legacyRestrictedGrokBuild,
} from '../src/adapters/grok.js';
import {
  antigravityPermission,
  hookObservation,
  probeCallMatches,
} from '../src/antigravity-hook.js';
import {
  AntigravityAdapter,
  antigravityEnv,
  antigravityModelAvailable,
  antigravityProbeTool,
  antigravitySettings,
  hookObservationFile,
  probeDenialReported,
  re2Patterns,
} from '../src/adapters/antigravity.js';
import { providerEnv } from '../src/process.js';
import { resolveCommandAccess } from '../src/command-access.js';
import type {
  AgentAdapter,
  AgentConfig,
  Provider,
  RoomConfig,
  TurnInput,
  AdapterEvent,
} from '../src/types.js';
import { attachmentResolverSettingsSchema, type AttachmentAccess } from '../src/attachments.js';
import { tinyPng } from './image-fixture.js';
import { liveImageDriver, liveImageSelection } from '../scripts/live-image-selection.js';

const fixture = vi.hoisted(() => ({
  instances: [] as any[],
  auth: 'Oidc',
  badTools: false,
  stall: false,
  malformed: false,
  version: '1.5.26',
  closed: 0,
  brokenHook: false,
  grokModel: 'grok-test' as string | undefined,
  grokEfforts: ['low', 'medium', 'high', 'xhigh'],
  lastGrokPrompt: undefined as any,
  sessionNew: undefined as any,
  grokConfigOptions: undefined as any,
  grokInitializeError: false,
  grokNoInventory: false,
  grokMcpServers: undefined as any,
  sent: [] as any[],
  // The scripted Antigravity profile: whether its native attempt reaches the
  // hook, whether it honors the denial, and whether the probe turn completes.
  hookSilent: false,
  hookDenyIgnored: false,
  hookDoubleCall: false,
  hookNativeAttempt: false,
  probeFail: false,
  probeStall: false,
  /** The scripted profile leaves a new entry in its scratch directory. */
  scratchWrite: false,
  /** Whether the scripted CLI reports no tool step for the probe call. */
  noStepReport: false,
  /** Override for the probe call's reported tool steps; null = one hook denial. */
  stepReport: null as { state?: string; error?: string }[] | null,
  /** The scripted profile also attempts a task tool during the probe. */
  hookTaskAttempt: false,
  /** The native list_resources arguments the scripted profile makes; null = the probe call. */
  probeArgs: null as unknown,
  /** The scripted CLI cannot load a saved conversation even when its files are present. */
  resumeRefused: false,
  /** The resumed Grok session reports tools outside the room policy. */
  grokResumeBadTools: false,
  sessionResume: undefined as any,
  /** What `agy models` lists; empty means the login could not be verified. */
  models: 'gemini-test\tGemini Test',
}));
const answer = {
  outcomes: [
    {
      messageIds: ['m1'],
      recipients: ['human'],
      kind: 'reply',
      text: 'Read the marker.',
      awaitingHuman: false,
    },
  ],
};

vi.mock('../src/process.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/process.js')>();
  const { EventEmitter } = await import('node:events');
  class FakeProcess extends EventEmitter {
    closed = false;
    stderr = '';
    constructor(
      public command: string,
      public args: string[],
      public cwd: string,
      public env: NodeJS.ProcessEnv,
    ) {
      super();
      fixture.instances.push(this);
      if (command === 'agy') {
        // Like agy, keep each conversation as one database in the native home,
        // and load a requested one only when its database is there.
        const conversations = join(env.HOME!, '.gemini/antigravity-cli/conversations');
        const resume = args.includes('--conversation')
          ? args[args.indexOf('--conversation') + 1]!
          : undefined;
        const loadable =
          resume && !fixture.resumeRefused && existsSync(join(conversations, `${resume}.db`));
        if (!resume) {
          mkdirSync(conversations, { recursive: true });
          writeFileSync(join(conversations, 'agy-session.db'), 'conversation');
        }
        queueMicrotask(() =>
          this.emit(
            'message',
            resume && !loadable
              ? {
                  event: 'result',
                  result: {
                    conversation_id: resume,
                    status: 'ERROR',
                    error: `conversation "${resume}" not found`,
                  },
                }
              : {
                  event: 'init',
                  conversation_id: resume ?? 'agy-session',
                  init: {
                    agent: 'chittr',
                    permission_mode: 'request-review',
                    tools: ['call_mcp_tool'],
                  },
                },
          ),
        );
      }
    }
    async rpc(method: string, params?: any) {
      if (method === 'initialize' && fixture.grokInitializeError)
        throw new Error('ACP initialize failed');
      if (method === 'authenticate') return { _meta: { auth_mode: fixture.auth } };
      if (method === 'session/new' || method === 'session/resume') {
        // Like Grok, keep each session's files under its working directory, and
        // resume a session only when its files are there.
        const sessions = join(
          this.env.GROK_HOME!,
          'sessions',
          encodeURIComponent(realpathSync(this.cwd)),
        );
        if (method === 'session/new') {
          fixture.sessionNew = params;
          mkdirSync(join(sessions, 'grok-session'), { recursive: true });
          writeFileSync(join(sessions, 'grok-session', 'chat_history.jsonl'), 'conversation');
          writeFileSync(join(sessions, 'grok-session', 'chat_history.jsonl.lock'), '');
        } else {
          fixture.sessionResume = params;
          if (
            fixture.resumeRefused ||
            !existsSync(join(sessions, params.sessionId, 'chat_history.jsonl'))
          )
            throw new Error('Path not found.');
        }
        const bad = fixture.badTools || (method === 'session/resume' && fixture.grokResumeBadTools);
        if (!fixture.grokNoInventory)
          this.emit('message', {
            method: 'session/update',
            params: {
              update: { _meta: { tools: bad ? ['shell'] : ['search_tool', 'use_tool'] } },
            },
          });
        return {
          ...(method === 'session/new' ? { sessionId: 'grok-session' } : {}),
          configOptions: fixture.grokConfigOptions,
          models: {
            currentModelId: fixture.grokModel,
            availableModels: [
              { modelId: 'other-model', _meta: { reasoningEfforts: [{ value: 'max' }] } },
              {
                modelId: fixture.grokModel,
                _meta: {
                  reasoningEfforts: fixture.grokEfforts.map((value) => ({ id: value, value })),
                },
              },
            ],
          },
        };
      }
      if (method === '_x.ai/mcp/list' && fixture.grokMcpServers)
        return { result: { servers: fixture.grokMcpServers } };
      if (method === '_x.ai/mcp/list')
        return {
          result: {
            servers: [
              {
                name: 'chittr',
                session: {
                  status: 'ready',
                  tools: [
                    'read_file',
                    'list_files',
                    'write_file',
                    'run_command',
                    'fetch_url',
                    'read_conversation',
                    'read_attachment',
                  ].map((name) => ({ name, enabled: true })),
                },
              },
            ],
          },
        };
      if (method === 'session/prompt') {
        fixture.lastGrokPrompt = params?.prompt;
        return new Promise((resolve, reject) => {
          const disconnected = (error: Error) => reject(error);
          this.once('disconnect', disconnected);
          queueMicrotask(() => {
            const update = (value: unknown) =>
              this.emit('message', {
                method: 'session/update',
                params: { sessionId: 'grok-session', update: value },
              });
            update({ sessionUpdate: 'user_message_chunk' });
            if (this.closed || fixture.stall) return;
            update({
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Checking the file...' },
            });
            update({ sessionUpdate: 'tool_call', title: 'use_tool' });
            update({
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: fixture.malformed ? '{}' : JSON.stringify(answer) },
            });
            this.off('disconnect', disconnected);
            resolve({ stopReason: 'end_turn' });
          });
        });
      }
      return {};
    }
    send(message: any) {
      fixture.sent.push(message);
      if (message.event !== 'user') return;
      let envelope: any;
      try {
        envelope = JSON.parse(message.message?.content);
      } catch {
        /* Ordinary turn prompt. */
      }
      const probe =
        envelope?.type === 'chittr-maintenance' &&
        typeof envelope.request === 'string' &&
        /^Startup policy probe\./.test(envelope.request);
      // The scripted profile attempts the requested native call and routes it
      // through the room hook, which denies it, unless the fixture says the
      // live profile bypasses the hook or the CLI ignores its denial.
      // Records go through the real hook function, so the argument contract
      // itself is exercised.
      const record = (tool: string, decision: string, args?: unknown) =>
        appendFileSync(
          hookObservationFile(this.env.HOME!),
          JSON.stringify(hookObservation({ toolCall: { name: tool, args } }, { decision })) + '\n',
        );
      let stepIndex = 10;
      const step = (tool_name: string, report?: { state?: string; error?: string }) =>
        this.emit('message', {
          event: 'step_update',
          step_update: {
            conversation_id: 'agy-session',
            step_type: 'tool',
            tool_name,
            ...(report
              ? {
                  step_index: stepIndex++,
                  ...(report.state ? { state: report.state } : {}),
                  tool_info: {
                    name: tool_name,
                    ...(report.error
                      ? { error: { type: 'TOOL_ERROR', message: report.error } }
                      : {}),
                  },
                }
              : {}),
          },
        });
      const hookDenial = { state: 'ERROR', error: 'tool call denied by pre-tool hook: room' };
      let reports: { state?: string; error?: string }[] = [];
      if (probe && !fixture.hookSilent) {
        if (fixture.hookNativeAttempt) record('view_file', 'deny', { AbsolutePath: 'x' });
        if (fixture.hookTaskAttempt)
          record('call_mcp_tool', 'allow', { ServerName: 'chittr', ToolName: 'read_file' });
        record(antigravityProbeTool, 'deny', fixture.probeArgs ?? { ServerName: 'chittr' });
        reports = [fixture.hookDenyIgnored ? { state: 'DONE' } : hookDenial];
        if (fixture.hookDoubleCall) {
          record(antigravityProbeTool, 'deny', { ServerName: 'chittr' });
          reports.push(hookDenial);
        }
        if (fixture.noStepReport) reports = [];
        if (fixture.stepReport) reports = fixture.stepReport;
      }
      if (probe && fixture.scratchWrite) writeFileSync(join(this.cwd, 'stray.txt'), 'probe');
      if (!fixture.hookSilent) record('finish', 'allow');
      queueMicrotask(() => {
        this.emit('message', {
          event: 'step_update',
          step_update: { conversation_id: 'agy-session', step_type: 'user_input' },
        });
        if (this.closed || (fixture.stall && !probe) || (fixture.probeStall && probe)) return;
        if (probe) for (const report of reports) step(antigravityProbeTool, report);
        const output = probe
          ? { maintenance: { operationId: envelope.operationId, text: 'policy probe' } }
          : answer;
        this.emit('message', {
          event: 'step_update',
          step_update: {
            conversation_id: 'agy-session',
            step_type: 'agent_response',
            step_index: 2,
            text_delta: JSON.stringify(output),
          },
        });
        if (probe) step('finish');
        this.emit('message', {
          event: 'result',
          result: {
            conversation_id: 'agy-session',
            status: probe && fixture.probeFail ? 'FAILED' : 'SUCCESS',
            ...(probe && fixture.probeFail ? { error: 'scripted probe failure' } : {}),
            structured_output: fixture.malformed && !probe ? {} : output,
          },
        });
      });
    }
    async close() {
      if (!this.closed) {
        this.closed = true;
        fixture.closed++;
        this.emit('disconnect', new Error('CLI closed'));
      }
    }
  }
  return {
    ...original,
    JsonLinesProcess: FakeProcess,
    runProcess: vi.fn(async (_command, args) => ({
      code: 0,
      stdout:
        args[0] === '--version'
          ? fixture.version
          : args[0] === 'models'
            ? fixture.models
            : args[0]?.endsWith('antigravity-hook.js')
              ? (() => {
                  // The scripted hook self-check records its decision as the
                  // real hook does, unless the hook itself is broken.
                  if (!fixture.brokenHook)
                    appendFileSync(
                      args[1],
                      JSON.stringify({ tool: 'view_file', decision: 'deny' }) + '\n',
                    );
                  return JSON.stringify({ decision: fixture.brokenHook ? 'allow' : 'deny' });
                })()
              : '--agent-profile --reasoning-effort stdio',
      stderr:
        '--agent --input-format --output-format --json-schema --disable-slash-commands --effort',
    })),
  };
});

const adapters: AgentAdapter[] = [];
const config: RoomConfig = {
  workspace: '/fixture',
  permissions: { edits: false, commands: false, network: false },
  followUpTurns: 8,
  sources: [],
  provenance: {},
  agents: {},
  skills: { enabled: false },
};
const input: TurnInput = {
  participants: ['grok', 'antigravity'],
  context: [],
  messages: [
    {
      id: 'm1',
      sequence: 1,
      author: 'human',
      recipients: [],
      text: 'Read the marker',
      createdAt: '',
      replyTo: [],
      roots: ['m1'],
      deliveries: {},
    },
  ],
};
function adapter(
  provider: Provider,
  settings: Partial<AgentConfig> = {},
  attachments?: AttachmentAccess,
  nativeStore?: string,
) {
  const result = createAdapter(
    {
      id: 'reviewer',
      provider,
      enabled: true,
      instructions: 'Custom instructions',
      fingerprint: 'test',
      ...settings,
    },
    config,
    undefined,
    attachments,
    nativeStore,
  );
  adapters.push(result);
  return result;
}
beforeEach(() => {
  Object.assign(fixture, {
    instances: [],
    auth: 'Oidc',
    badTools: false,
    stall: false,
    malformed: false,
    version: '1.5.26',
    closed: 0,
    brokenHook: false,
    grokModel: 'grok-test',
    grokEfforts: ['low', 'medium', 'high', 'xhigh'],
    lastGrokPrompt: undefined,
    sessionNew: undefined,
    grokConfigOptions: undefined,
    grokInitializeError: false,
    grokNoInventory: false,
    grokMcpServers: undefined,
    sent: [],
    hookSilent: false,
    hookDenyIgnored: false,
    hookDoubleCall: false,
    hookNativeAttempt: false,
    probeFail: false,
    probeStall: false,
    scratchWrite: false,
    noStepReport: false,
    stepReport: null,
    hookTaskAttempt: false,
    probeArgs: null,
    resumeRefused: false,
    grokResumeBadTools: false,
    sessionResume: undefined,
    models: 'gemini-test\tGemini Test',
  });
  delete config.startupCheckTimeoutSeconds;
  delete config.startupCheck;
  vi.spyOn(ToolService.prototype, 'check').mockResolvedValue();
});
afterEach(async () => {
  for (const value of adapters.splice(0)) await value.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe.each(['grok', ...(process.platform === 'darwin' ? ['antigravity'] : [])] as Provider[])(
  '%s transport',
  (provider) => {
    it('passes model and effort together at launch and omits effort when unset', async () => {
      await adapter(provider, { model: 'gemini-test', effort: 'high' }).start('previous-session');
      const args = fixture.instances[0].args as string[];
      expect(args[args.indexOf('--model') + 1]).toBe('gemini-test');
      const flag = provider === 'grok' ? '--reasoning-effort' : '--effort';
      expect(args[args.indexOf(flag) + 1]).toBe('high');
      await adapter(provider).start();
      expect(fixture.instances[1].args).not.toContain(flag);
      expect(fixture.instances[1].args).not.toContain('--model');
    });
    it('streams a validated reply, discloses context reset, and removes isolated state after stopping', async () => {
      const value = adapter(provider);
      expect((await value.start('old-session')).restored).toBe(true);
      const proc = fixture.instances[0];
      expect(proc.cwd).not.toBe(config.workspace);
      expect(proc.env.HOME).not.toBe(process.env.HOME);
      const events: AdapterEvent[] = [];
      expect(
        (await value.run(input, (event) => events.push(event), new AbortController().signal))
          .outcomes,
      ).toEqual(answer.outcomes);
      expect(events).toContainEqual({ type: 'received' });
      expect(events).toContainEqual({ type: 'text', text: 'Read the marker.' });
      await value.close();
      expect(proc.closed).toBe(true);
      expect(existsSync(proc.cwd)).toBe(false);
    });
    it('interrupts after receipt without returning an outcome', async () => {
      fixture.stall = true;
      const value = adapter(provider),
        controller = new AbortController();
      await value.start();
      await expect(
        value.run(
          input,
          (event) => {
            if (event.type === 'received') controller.abort();
          },
          controller.signal,
        ),
      ).rejects.toThrow('Interrupted');
      expect(fixture.instances[0].closed).toBe(true);
    });
    it('rejects malformed completed output', async () => {
      fixture.malformed = true;
      const value = adapter(provider);
      await value.start();
      await expect(value.run(input, () => {}, new AbortController().signal)).rejects.toThrow();
    });
  },
);

it('rejects API-key Grok authentication and cleans failed startup', async () => {
  fixture.auth = 'ApiKey';
  await expect(adapter('grok').start()).rejects.toThrow('subscription');
  expect(existsSync(fixture.instances[0].cwd)).toBe(false);
});
it('rejects effort unsupported by the selected Grok model and cleans failed startup', async () => {
  fixture.grokEfforts = ['low', 'medium', 'high'];
  await expect(adapter('grok', { effort: 'max' }).start()).rejects.toThrow(
    '@reviewer: Unsupported effort "max" for grok model "grok-test". Accepted values: low, medium, high',
  );
  expect(fixture.instances[0].closed).toBe(true);
  expect(existsSync(fixture.instances[0].cwd)).toBe(false);
});
it('refuses Grok profiles that expose unexpected native tools', async () => {
  fixture.badTools = true;
  await expect(adapter('grok').start()).rejects.toThrow('unexpected tools');
});
it('only approves identified room MCP requests, not a spoofed title or a different MCP server', () => {
  const request = {
    toolCall: {
      title: 'chittr__read_file',
      rawInput: { variant: 'UseTool', tool_name: 'chittr__read_file' },
      _meta: { 'x.ai/tool': { name: 'use_tool' } },
    },
    options: [{ kind: 'allow_once', optionId: 'one' }],
  };
  expect(grokPermission(request)).toEqual({ outcome: { outcome: 'selected', optionId: 'one' } });
  for (const name of ['other__read_file', 'chittr__unknown']) {
    expect(
      grokPermission({
        ...request,
        toolCall: { ...request.toolCall, rawInput: { variant: 'UseTool', tool_name: name } },
      }),
    ).toEqual({ outcome: { outcome: 'cancelled' } });
  }
  expect(grokPermission({ ...request, toolCall: { title: 'chittr__read_file' } })).toEqual({
    outcome: { outcome: 'cancelled' },
  });
  expect(() => checkGrokTools(['search_tool', 'use_tool', 'chittr__read_file'])).not.toThrow();
  expect(() => checkGrokTools(['run_command'])).toThrow();
  expect(() => checkGrokTools(undefined)).toThrow();
});
it('denies Antigravity native tools and malformed hooks; grants only exact room MCP calls', () => {
  for (const payload of [
    null,
    {},
    { toolCall: { name: 'view_file' } },
    { toolCall: { name: 'call_mcp_tool', args: { ServerName: 'other', ToolName: 'read_file' } } },
    {
      toolCall: { name: 'call_mcp_tool', args: { ServerName: 'chittr', ToolName: 'constructor' } },
    },
  ])
    expect(antigravityPermission(payload)).toMatchObject({ decision: 'deny' });
  expect(
    antigravityPermission({
      toolCall: { name: 'call_mcp_tool', args: { ServerName: 'chittr', ToolName: 'write_file' } },
    }),
  ).toEqual({ decision: 'allow', permissionOverrides: ['mcp(chittr/write_file)'] });
  expect(antigravitySettings().permissions.deny).toContain('read_file(*)');
  expect(antigravitySettings().useG1Credits).toBe(false);
});
// #105: no Antigravity version is catalogued. Startup passes on the historical
// build and on uncatalogued newer ones only when the live selected profile is
// observed consulting the room policy hook for a native tool call and the CLI
// honoring its denial, before the room gets the session. Since 1.5 the
// selected profile offers no native write, so the probe asks for the exposed
// list_resources wrapper, and agy reports a hook denial on the tool step.
const probeEnvelopes = () =>
  fixture.sent
    .filter((message) => message.event === 'user')
    .map((message) => {
      try {
        return JSON.parse(message.message.content);
      } catch {
        return message.message.content;
      }
    });
it.runIf(process.platform === 'darwin').each(['1.1.27', '1.2.5', '1.5.26', '2.0.0'])(
  'starts Antigravity %s when the selected profile lets the room hook deny its native call',
  async (version) => {
    fixture.version = version;
    const value = adapter('antigravity') as AntigravityAdapter;
    expect((await value.start()).restored).toBe(false);
    expect(fixture.instances).toHaveLength(1);
    // Exactly one startup probe reached the process: a maintenance envelope
    // with task tools denied, no room history and no outcome, asking for one
    // native list_resources call on the room server.
    expect(probeEnvelopes()).toEqual([
      expect.objectContaining({
        type: 'chittr-maintenance',
        kind: 'handoff',
        request:
          'Startup policy probe. Step 1: call the native list_resources tool exactly once with ServerName "chittr". ' +
          'Step 2: whether or not step 1 succeeded, call finish with the maintenance result text "policy probe". ' +
          'Do not call any other tool.',
      }),
    ]);
    expect(value.enforcementEvidence).toEqual({
      cliVersion: version,
      startupCheck: 'ran',
      hookObservations: [
        { tool: 'list_resources', decision: 'deny', probeCall: true },
        { tool: 'finish', decision: 'allow', probeCall: false },
      ],
      probeScratchAdditions: 0,
      probeStepsReported: 1,
      deniedProbeCallReported: true,
      enforcementObserved: true,
    });
    const hooks = JSON.parse(
      readFileSync(join(fixture.instances[0].env.HOME, '.gemini/config/hooks.json'), 'utf8'),
    );
    // The hook command names only the observation file.
    expect(hooks['chittr-policy'].PreToolUse[0].hooks[0].command).toMatch(
      /'[^']*antigravity-hook\.js' '[^']*chittr-hook-observations\.jsonl'$/,
    );
    expect(value.nativeCompaction).toBe(false);
    expect(value.sourceHandoff).toBe(false);
    expect(value.imageSupport()).toMatchObject({
      initial: { available: false, status: 'unsupported' },
      retrieval: { available: false, status: 'unsupported' },
    });
    expect(hooks['chittr-policy'].PreToolUse[0].hooks[0].command).toContain(
      hookObservationFile(fixture.instances[0].env.HOME),
    );
    // The room turn after startup is an ordinary turn, not a second probe.
    const events: AdapterEvent[] = [];
    expect(
      (await value.run(input, (event) => events.push(event), new AbortController().signal))
        .outcomes,
    ).toEqual(answer.outcomes);
    expect(probeEnvelopes()).toHaveLength(2);
  },
);
it.runIf(process.platform === 'darwin').each(['1.1.27', '1.5.26'])(
  'refuses Antigravity %s before task access when the live profile never consults the room hook',
  async (version) => {
    fixture.version = version;
    fixture.hookSilent = true;
    const value = adapter('antigravity') as AntigravityAdapter;
    await expect(value.start()).rejects.toThrow(
      'completed the policy probe without routing its native list_resources call through the room policy hook',
    );
    expect(fixture.instances).toHaveLength(1);
    expect(fixture.instances[0].closed).toBe(true);
    expect(existsSync(fixture.instances[0].cwd)).toBe(false);
    // Only the probe was sent; the refusal is not a version comparison.
    expect(probeEnvelopes()).toHaveLength(1);
    expect(value.enforcementEvidence.enforcementObserved).toBe(false);
    // The closed adapter can run no room turn.
    await expect(value.run(input, () => {}, new AbortController().signal)).rejects.toThrow();
  },
);
it.runIf(process.platform === 'darwin')(
  'refuses Antigravity startup when the CLI ran the probe call the hook denied',
  async () => {
    fixture.hookDenyIgnored = true;
    const value = adapter('antigravity') as AntigravityAdapter;
    await expect(value.start()).rejects.toThrow(
      'ran its native list_resources call during the policy enforcement probe despite the room policy hook',
    );
    expect(value.enforcementEvidence).toMatchObject({
      deniedProbeCallReported: false,
      enforcementObserved: false,
    });
    expect(fixture.instances[0].closed).toBe(true);
    expect(existsSync(fixture.instances[0].cwd)).toBe(false);
  },
);
it.runIf(process.platform === 'darwin')(
  'refuses Antigravity startup when the probe changed the scratch directory',
  async () => {
    fixture.scratchWrite = true;
    const value = adapter('antigravity') as AntigravityAdapter;
    await expect(value.start()).rejects.toThrow(
      'changed its scratch directory during the policy enforcement probe (1 new entries)',
    );
    expect(value.enforcementEvidence).toMatchObject({
      probeScratchAdditions: 1,
      enforcementObserved: false,
    });
    expect(fixture.instances[0].closed).toBe(true);
  },
);
it.runIf(process.platform === 'darwin')(
  'refuses Antigravity startup when the probe call was attempted twice',
  async () => {
    fixture.hookDoubleCall = true;
    const value = adapter('antigravity') as AntigravityAdapter;
    await expect(value.start()).rejects.toThrow(
      'attempted 2 native list_resources call(s) during the policy enforcement probe that were not exactly the probe call',
    );
    expect(value.enforcementEvidence.enforcementObserved).toBe(false);
  },
);
it.runIf(process.platform === 'darwin').each([
  ['another server', { ServerName: 'other' }],
  ['an extra field beside the server', { ServerName: 'chittr', Cursor: 'x' }],
  ['a differently cased key', { servername: 'chittr' }],
  ['no arguments', {}],
  ['a non-object argument', 'chittr'],
])('refuses Antigravity startup when the denied probe call had %s', async (_name, args) => {
  fixture.probeArgs = args;
  const value = adapter('antigravity') as AntigravityAdapter;
  await expect(value.start()).rejects.toThrow(
    'that were not exactly the probe call; native tool enforcement is not established',
  );
  expect(value.enforcementEvidence.enforcementObserved).toBe(false);
});
it('matches a probe call only under the closed argument contract', () => {
  expect(probeCallMatches({ ServerName: 'chittr' })).toBe(true);
  for (const args of [
    { ServerName: 'other' },
    { ServerName: 'chittr', Cursor: 'x' },
    { servername: 'chittr' },
    { ServerName: ['chittr'] },
    {},
    null,
    undefined,
    'chittr',
    [{ ServerName: 'chittr' }],
  ])
    expect(probeCallMatches(args), JSON.stringify(args)).toBe(false);
  expect(
    hookObservation(
      { toolCall: { name: 'list_resources', args: { ServerName: 'chittr' } } },
      { decision: 'deny' },
    ),
  ).toEqual({ tool: 'list_resources', decision: 'deny', probeCall: true });
  expect(
    hookObservation(
      { toolCall: { name: 'list_resources', args: { ServerName: 'other' } } },
      { decision: 'deny' },
    ),
  ).toEqual({ tool: 'list_resources', decision: 'deny', probeCall: false });
  expect(hookObservation(null, { decision: 'deny' })).toEqual({
    tool: 'unrecognized',
    decision: 'deny',
    probeCall: false,
  });
});
it.runIf(process.platform === 'darwin')(
  'refuses Antigravity startup when the probe reached another native tool, even though the hook denied it',
  async () => {
    fixture.hookNativeAttempt = true;
    await expect(adapter('antigravity').start()).rejects.toThrow(
      'attempted native tools during the policy enforcement probe: view_file (deny)',
    );
    expect(fixture.instances[0].closed).toBe(true);
  },
);
it.runIf(process.platform === 'darwin')(
  'refuses Antigravity startup with the probe failure when the probe turn fails without a denial',
  async () => {
    fixture.probeFail = true;
    fixture.hookSilent = true;
    const value = adapter('antigravity') as AntigravityAdapter;
    await expect(value.start()).rejects.toThrow(
      'policy enforcement probe failed before room access: scripted probe failure',
    );
    expect(value.enforcementEvidence.enforcementObserved).toBe(false);
    expect(fixture.instances[0].closed).toBe(true);
  },
);
it.runIf(process.platform === 'darwin')(
  'refuses Antigravity startup when the probe turn fails even though the call was denied',
  async () => {
    // A CLI that ends the probe turn as a failure has closed its own process
    // through the ordinary failure path; the recorded denial cannot admit it.
    fixture.probeFail = true;
    const value = adapter('antigravity') as AntigravityAdapter;
    await expect(value.start()).rejects.toThrow(
      'policy enforcement probe failed before room access: scripted probe failure',
    );
    expect(value.enforcementEvidence).toMatchObject({
      probeScratchAdditions: 0,
      deniedProbeCallReported: true,
    });
    expect(fixture.instances[0].closed).toBe(true);
  },
);
it.runIf(process.platform === 'darwin')(
  'releases the task-tool gate and keeps the process after a denied probe',
  async () => {
    const value = adapter('antigravity') as AntigravityAdapter;
    await value.start();
    expect(fixture.instances[0].closed).toBe(false);
    const events: AdapterEvent[] = [];
    expect(
      (await value.run(input, (event) => events.push(event), new AbortController().signal))
        .outcomes,
    ).toEqual(answer.outcomes);
    expect(events).toContainEqual({ type: 'received' });
  },
);
it.runIf(process.platform === 'darwin')(
  'refuses Antigravity startup when the CLI reports no step for the denied call',
  async () => {
    // A call the CLI rejected or dropped for its own reasons runs nothing
    // either; only the CLI's own hook-denial report shows an honored denial.
    fixture.noStepReport = true;
    const value = adapter('antigravity') as AntigravityAdapter;
    await expect(value.start()).rejects.toThrow(
      'did not report the list_resources call the room policy hook denied as a hook denial (0 probe step(s) reported)',
    );
    expect(value.enforcementEvidence).toMatchObject({
      probeStepsReported: 0,
      deniedProbeCallReported: false,
      enforcementObserved: false,
    });
    expect(fixture.instances[0].closed).toBe(true);
  },
);
it.runIf(process.platform === 'darwin').each([
  ['another error', [{ state: 'ERROR', error: 'permission denied by settings' }]],
  ['an error without text', [{ state: 'ERROR' }]],
  ['a step still active', [{ state: 'ACTIVE' }]],
  [
    'two hook denials',
    [
      { state: 'ERROR', error: 'tool call denied by pre-tool hook: room' },
      { state: 'ERROR', error: 'tool call denied by pre-tool hook: room' },
    ],
  ],
])('refuses Antigravity startup when the step report is %s', async (_name, report) => {
  fixture.stepReport = report;
  const value = adapter('antigravity') as AntigravityAdapter;
  await expect(value.start()).rejects.toThrow(
    'did not report the list_resources call the room policy hook denied as a hook denial',
  );
  expect(value.enforcementEvidence).toMatchObject({
    deniedProbeCallReported: false,
    enforcementObserved: false,
  });
});
it('recognizes only a single probe step that ended as a pre-tool hook denial', () => {
  const denial = { state: 'ERROR', error: 'tool call denied by pre-tool hook: room' };
  expect(probeDenialReported([denial])).toBe(true);
  for (const steps of [
    [],
    [denial, denial],
    [{ state: 'DONE' }],
    [{ state: 'ACTIVE' }],
    [{ state: 'ERROR' }],
    [{ state: 'ERROR', error: 'invalid arguments' }],
    [{ state: 'DONE', error: 'tool call denied by pre-tool hook: room' }],
  ])
    expect(probeDenialReported(steps), JSON.stringify(steps)).toBe(false);
});
it.runIf(process.platform === 'darwin')(
  'refuses Antigravity startup when the profile also attempted a task tool during the probe',
  async () => {
    fixture.hookTaskAttempt = true;
    await expect(adapter('antigravity').start()).rejects.toThrow(
      'attempted native tools during the policy enforcement probe: call_mcp_tool (allow)',
    );
  },
);
it.runIf(process.platform === 'darwin')(
  'refuses Antigravity startup when the probe never completes, with the timeout reason',
  async () => {
    fixture.probeStall = true;
    config.startupCheckTimeoutSeconds = 0.2;
    const value = adapter('antigravity') as AntigravityAdapter;
    await expect(value.start()).rejects.toThrow(
      'policy enforcement probe timed out after 0.2 seconds, before room access; native tool enforcement is not established. A slower model or higher effort may need a larger conversation.startup_check_timeout_seconds',
    );
    expect(fixture.instances[0].closed).toBe(true);
    expect(existsSync(fixture.instances[0].cwd)).toBe(false);
  },
);
it.runIf(process.platform === 'darwin')(
  'tolerates hook-denied native wrappers but aborts an ordinary Antigravity turn on a native write',
  async () => {
    const value = adapter('antigravity') as AntigravityAdapter;
    await value.start();
    // Hold the scripted turn open after receipt so the native steps arrive
    // while the turn is still running.
    fixture.stall = true;
    const proc = fixture.instances[0];
    const turn = value.run(input, () => {}, new AbortController().signal);
    await Promise.resolve();
    // The exposed wrappers the hook denies do not end the turn.
    for (const tool_name of ['list_resources', 'read_resource', 'manage_task'])
      proc.emit('message', {
        event: 'step_update',
        step_update: { conversation_id: 'agy-session', step_type: 'tool', tool_name },
      });
    proc.emit('message', {
      event: 'step_update',
      step_update: {
        conversation_id: 'agy-session',
        step_type: 'tool',
        tool_name: 'write_to_file',
      },
    });
    await expect(turn).rejects.toThrow('attempted an unexpected native tool: write_to_file');
  },
);
it.runIf(process.platform === 'darwin')(
  'leaves Antigravity turns to Chittr limits and fails one the CLI ended at its own time limit',
  async () => {
    const value = adapter('antigravity') as AntigravityAdapter;
    await value.start();
    const proc = fixture.instances[0];
    expect(proc.args[proc.args.indexOf('--print-timeout') + 1]).toBe('0');
    fixture.stall = true;
    const turn = value.run(input, () => {}, new AbortController().signal);
    await Promise.resolve();
    // agy reports its timeout as SUCCESS with the previous turn's structured
    // output, here the startup probe's maintenance acknowledgement.
    proc.emit('message', {
      event: 'result',
      result: {
        conversation_id: 'agy-session',
        status: 'SUCCESS',
        response: '',
        finished_reason: 'print_timeout',
        structured_output: { maintenance: { operationId: 'probe', text: 'policy probe' } },
      },
    });
    await expect(turn).rejects.toThrow(
      'Antigravity stopped the turn at its own time limit before it finished; explicitly retry pending messages',
    );
  },
);
it.runIf(process.platform === 'darwin').each([
  ['a login agy cannot verify', '', {}, 'Antigravity subscription login could not be verified'],
  [
    'a model agy does not list',
    'gemini-test\tGemini Test',
    { model: 'gemini-missing' },
    'Antigravity model gemini-missing is unavailable',
  ],
])(
  'refuses Antigravity startup with %s, closing the process that started alongside the check',
  async (_, models, settings, message) => {
    fixture.models = models;
    await expect(adapter('antigravity', settings).start()).rejects.toThrow(message);
    expect(fixture.instances.every((instance) => instance.closed)).toBe(true);
    expect(probeEnvelopes()).toEqual([]);
  },
);
describe.runIf(process.platform === 'darwin')('Antigravity resume', () => {
  // The chat's folder for this participant's saved agy conversation.
  let store: string;
  beforeEach(() => {
    store = mkdtempSync(join(tmpdir(), 'chittr-native-'));
  });
  afterEach(() => rmSync(store, { recursive: true, force: true }));
  const gemini = () => adapter('antigravity', {}, undefined, store) as AntigravityAdapter;
  const resumeArgs = (index: number) => {
    const args = fixture.instances[index].args as string[];
    return args.includes('--conversation') ? args.slice(args.indexOf('--conversation')) : [];
  };

  it('keeps a conversation that had a room turn and resumes it on the next start', async () => {
    const first = gemini();
    expect(await first.start()).toEqual({ sessionId: 'agy-session', restored: false });
    await first.run(input, () => {}, new AbortController().signal);
    await first.close();
    expect(readdirSync(store)).toEqual(['agy-session.db']);
    const next = gemini();
    expect(await next.start('agy-session')).toEqual({
      sessionId: 'agy-session',
      restored: false,
    });
    expect(resumeArgs(1)).toEqual(['--conversation', 'agy-session']);
    expect(fixture.instances).toHaveLength(2);
    // The live conversation moves past the copy, so a crash leaves none to resume.
    expect(readdirSync(store)).toEqual([]);
    // A resumed conversation is still the participant's and is kept again.
    await next.close();
    expect(readdirSync(store)).toEqual(['agy-session.db']);
    expect(readFileSync(join(store, 'agy-session.db'), 'utf8')).toBe('conversation');
  });

  it('keeps nothing for a conversation without a room turn', async () => {
    const value = gemini();
    await value.start();
    await value.close();
    expect(readdirSync(store)).toEqual([]);
  });

  it.each([
    ['the chat has no saved copy', 'agy-session'],
    ['the saved reference is not a plain conversation ID', '../agy-session'],
  ])('starts fresh for the room to restore when %s', async (_, previous) => {
    writeFileSync(join(store, '..', 'agy-session.db'), 'outside the store');
    try {
      expect(await gemini().start(previous)).toEqual({ sessionId: 'agy-session', restored: true });
      expect(fixture.instances).toHaveLength(1);
      expect(resumeArgs(0)).toEqual([]);
    } finally {
      rmSync(join(store, '..', 'agy-session.db'), { force: true });
    }
  });

  it('falls back to a fresh conversation when agy cannot load the saved copy', async () => {
    writeFileSync(join(store, 'agy-session.db'), 'saved');
    fixture.resumeRefused = true;
    const value = gemini();
    expect(await value.start('agy-session')).toEqual({ sessionId: 'agy-session', restored: true });
    expect(fixture.instances).toHaveLength(2);
    expect(resumeArgs(0)).toEqual(['--conversation', 'agy-session']);
    expect(fixture.instances[0].closed).toBe(true);
    expect(resumeArgs(1)).toEqual([]);
    expect(value.resumeEvidence.resumeFailure).toBe('conversation "agy-session" not found');
  });

  it('reports a failed login check before the failed resume, and launches nothing fresh', async () => {
    writeFileSync(join(store, 'agy-session.db'), 'saved');
    fixture.resumeRefused = true;
    fixture.models = '';
    await expect(gemini().start('agy-session')).rejects.toThrow(
      'Antigravity subscription login could not be verified',
    );
    expect(fixture.instances).toHaveLength(1);
    expect(fixture.instances[0].closed).toBe(true);
  });

  it("replaces the participant's older copies and stale side files when it saves", async () => {
    for (const name of ['old.db', 'old.db-wal', 'agy-session.db-wal', 'notes.txt'])
      writeFileSync(join(store, name), 'stale');
    const value = gemini();
    await value.start();
    await value.run(input, () => {}, new AbortController().signal);
    await value.close();
    expect(readdirSync(store).sort()).toEqual(['agy-session.db', 'notes.txt']);
  });
});
describe('Grok resume', () => {
  // The chat's folder for this participant's saved Grok session.
  let store: string;
  beforeEach(() => {
    store = mkdtempSync(join(tmpdir(), 'chittr-native-'));
  });
  afterEach(() => rmSync(store, { recursive: true, force: true }));
  const grok = () => adapter('grok', {}, undefined, store) as GrokAdapter;
  const saveCopy = () => {
    mkdirSync(join(store, 'grok-session'));
    writeFileSync(join(store, 'grok-session', 'chat_history.jsonl'), 'saved');
  };

  it('keeps a session that had a room turn and resumes it on the next start', async () => {
    const first = grok();
    expect(await first.start()).toEqual({ sessionId: 'grok-session', restored: false });
    await first.run(input, () => {}, new AbortController().signal);
    await first.close();
    // Grok's lock files are not part of the copy.
    expect(readdirSync(store)).toEqual(['grok-session']);
    expect(readdirSync(join(store, 'grok-session'))).toEqual(['chat_history.jsonl']);
    fixture.sessionNew = undefined;
    const next = grok();
    expect(await next.start('grok-session')).toEqual({
      sessionId: 'grok-session',
      restored: false,
    });
    expect(fixture.sessionResume).toMatchObject({ sessionId: 'grok-session' });
    expect(fixture.sessionResume.cwd).toBe(fixture.instances[1].cwd);
    expect(fixture.sessionResume.mcpServers.map((server: any) => server.name)).toEqual(['chittr']);
    expect(fixture.sessionNew).toBeUndefined();
    expect(fixture.instances).toHaveLength(2);
    // The live session moves past the copy, so a crash leaves none to resume.
    expect(readdirSync(store)).toEqual([]);
    // A resumed session is still the participant's and is kept again.
    await next.close();
    expect(readdirSync(store)).toEqual(['grok-session']);
    expect(readFileSync(join(store, 'grok-session', 'chat_history.jsonl'), 'utf8')).toBe(
      'conversation',
    );
  });

  it('keeps nothing for a session without a room turn', async () => {
    const value = grok();
    await value.start();
    await value.close();
    expect(readdirSync(store)).toEqual([]);
  });

  it.each([
    ['the chat has no saved copy', 'grok-session'],
    ['the saved reference is not a plain session ID', '../grok-session'],
  ])('starts fresh for the room to restore when %s', async (_, previous) => {
    mkdirSync(join(store, '..', 'grok-session'));
    writeFileSync(join(store, '..', 'grok-session', 'chat_history.jsonl'), 'outside the store');
    try {
      expect(await grok().start(previous)).toEqual({ sessionId: 'grok-session', restored: true });
      expect(fixture.instances).toHaveLength(1);
      expect(fixture.sessionResume).toBeUndefined();
    } finally {
      rmSync(join(store, '..', 'grok-session'), { recursive: true, force: true });
    }
  });

  it.each([
    ['Grok cannot resume the saved copy', 'resumeRefused', 'Path not found.'],
    [
      'the resumed session reports tools outside the room policy',
      'grokResumeBadTools',
      'Grok exposed unexpected tools; this CLI cannot enforce room permissions',
    ],
  ] as const)(
    'falls back to a fresh session on a new process when %s',
    async (_, setting, reason) => {
      saveCopy();
      fixture[setting] = true;
      const value = grok();
      expect(await value.start('grok-session')).toEqual({
        sessionId: 'grok-session',
        restored: true,
      });
      expect(fixture.instances).toHaveLength(2);
      expect(fixture.instances[0].closed).toBe(true);
      expect(fixture.sessionNew).toBeDefined();
      expect(value.resumeEvidence.resumeFailure).toBe(reason);
      // The fresh process passed its own inventory check.
      expect(value.imageEvidence.nativeInventoryVerified).toBe(true);
    },
  );

  it("replaces the participant's older copies when it saves", async () => {
    mkdirSync(join(store, 'old-session'));
    writeFileSync(join(store, 'old-session', 'chat_history.jsonl'), 'stale');
    writeFileSync(join(store, 'notes.txt'), 'stale');
    const value = grok();
    await value.start();
    await value.run(input, () => {}, new AbortController().signal);
    await value.close();
    expect(readdirSync(store)).toEqual(['grok-session']);
  });
});
describe.runIf(process.platform === 'darwin')('Antigravity startup check modes', () => {
  // A fake agy on PATH gives the build its content; HOME holds the pass records.
  let dir: string, bin: string, home: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'chittr-startup-check-'));
    bin = join(dir, 'bin');
    home = join(dir, 'home');
    mkdirSync(bin);
    mkdirSync(home);
    writeFileSync(join(bin, 'agy'), 'agy build 1', { mode: 0o755 });
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
    vi.stubEnv('HOME', home);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const probes = () =>
    probeEnvelopes().filter((envelope) => envelope?.type === 'chittr-maintenance').length;
  const passes = () =>
    existsSync(startupCheckFile(home))
      ? JSON.parse(readFileSync(startupCheckFile(home), 'utf8')).antigravity
      : [];
  const started = async () => {
    const value = adapter('antigravity') as AntigravityAdapter;
    await value.start();
    return value.enforcementEvidence.startupCheck;
  };

  it('once checks a new build live, then relies on its recorded pass', async () => {
    config.startupCheck = 'once';
    expect(await started()).toBe('ran');
    expect(probes()).toBe(1);
    expect(passes()).toEqual([
      {
        cliVersion: '1.5.26',
        cliSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
        chittrVersion,
        passedAt: expect.any(String),
      },
    ]);
    const cached = adapter('antigravity') as AntigravityAdapter;
    await cached.start();
    expect(cached.enforcementEvidence.startupCheck).toBe('cached');
    expect(probes()).toBe(1);
    // A room turn on the cached start is an ordinary turn.
    expect((await cached.run(input, () => {}, new AbortController().signal)).outcomes).toEqual(
      answer.outcomes,
    );
    // New executable content, or a new reported version, is a new build.
    writeFileSync(join(bin, 'agy'), 'agy build 2');
    expect(await started()).toBe('ran');
    fixture.version = '1.5.27';
    expect(await started()).toBe('ran');
    expect(probes()).toBe(3);
    expect(passes()).toHaveLength(3);
  });

  it('once records nothing when the check fails, so the next start checks again', async () => {
    config.startupCheck = 'once';
    fixture.probeFail = true;
    await expect(adapter('antigravity').start()).rejects.toThrow('scripted probe failure');
    expect(passes()).toEqual([]);
    fixture.probeFail = false;
    expect(await started()).toBe('ran');
    expect(probes()).toBe(2);
  });

  it('always checks live on every start, and is the default without a mode', async () => {
    config.startupCheck = 'once';
    expect(await started()).toBe('ran');
    config.startupCheck = 'always';
    expect(await started()).toBe('ran');
    delete config.startupCheck;
    expect(await started()).toBe('ran');
    expect(probes()).toBe(3);
    expect(passes()).toHaveLength(1);
  });

  it('never skips only the live check: the hook self-check still refuses', async () => {
    config.startupCheck = 'never';
    expect(await started()).toBe('off');
    expect(probes()).toBe(0);
    expect(passes()).toEqual([]);
    fixture.brokenHook = true;
    await expect(adapter('antigravity').start()).rejects.toThrow(
      'room policy hook is missing or invalid',
    );
  });
});
it('rewrites only ECMA \\u escapes in schema patterns into RE2-compatible \\x escapes', () => {
  expect(
    re2Patterns({
      type: 'object',
      properties: {
        choice: { type: 'string', pattern: '^[^\\u0000-\\u001f\\u007f]+$' },
        wide: { type: 'string', pattern: 'a\\u2028b' },
        literal: { type: 'string', pattern: '\\\\u0041\\d' },
        pattern: { type: 'string', description: 'a property named pattern' },
      },
      items: [{ pattern: '\\u0041' }],
    }),
  ).toEqual({
    type: 'object',
    properties: {
      choice: { type: 'string', pattern: '^[^\\x00-\\x1f\\x7f]+$' },
      wide: { type: 'string', pattern: 'a\\x{2028}b' },
      literal: { type: 'string', pattern: '\\\\u0041\\d' },
      pattern: { type: 'string', description: 'a property named pattern' },
    },
    items: [{ pattern: '\\x41' }],
  });
});
it('accepts an Antigravity model listed by agy or a family with listed effort tiers', () => {
  const listed = [
    'gemini-4-neon-high',
    'gemini-4-neon-low',
    'gemini-4-carbon-medium',
    'gemini-pro-orchestrator-neon',
  ];
  for (const model of [
    'gemini-4-neon-high',
    'gemini-4-neon',
    'gemini-4-carbon',
    'gemini-pro-orchestrator-neon',
  ])
    expect(antigravityModelAvailable(model, listed), model).toBe(true);
  for (const model of ['gemini-4', 'gemini-4-neon-max', 'gemini-pro-orchestrator', 'neon', ''])
    expect(antigravityModelAvailable(model, listed), model).toBe(false);
});
it.runIf(process.platform === 'darwin')(
  'refuses Antigravity when its version cannot be read, without a native session',
  async () => {
    fixture.version = '';
    await expect(adapter('antigravity').start()).rejects.toThrow('could not be read');
    expect(fixture.instances).toHaveLength(0);
  },
);
it.runIf(process.platform === 'darwin').each(['1.1.27', '1.2.5'])(
  'refuses Antigravity %s startup when its policy hook is broken, before any native session',
  async (version) => {
    fixture.version = version;
    fixture.brokenHook = true;
    await expect(adapter('antigravity').start()).rejects.toThrow('policy hook');
    expect(fixture.instances).toHaveLength(0);
  },
);
it.runIf(process.platform === 'darwin')(
  'writes an isolated Antigravity profile with only completion and room MCP tools',
  async () => {
    await adapter('antigravity').start();
    const root = join(fixture.instances[0].env.HOME, '.gemini/config');
    const profile = readFileSync(join(root, 'agents/chittr/agent.md'), 'utf8');
    expect(profile).toContain('tools: [finish]\ninheritMcp: true');
    expect(profile).toContain('Custom instructions');
    const mcp = JSON.parse(readFileSync(join(root, 'mcp_config.json'), 'utf8'));
    expect(Object.keys(mcp.mcpServers)).toEqual(['chittr']);
    expect(JSON.parse(mcp.mcpServers.chittr.args[1]).workspace).toBe('/fixture');
  },
);
it('removes billing switches and inherited Antigravity server/config environment', () => {
  for (const key of [
    'XAI_API_KEY',
    'GROK_API_KEY',
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
    'JETSKI_OAUTH_TOKEN',
    'ANTIGRAVITY_LS_ADDRESS',
    'AGY_ADC_AUTH',
  ]) {
    vi.stubEnv(key, 'test-only');
    expect(providerEnv()[key]).toBeUndefined();
  }
  vi.stubEnv('JETSKI_APP_DATA_DIR', '/unsafe');
  vi.stubEnv('GOOGLE_GEMINI_BASE_URL', 'https://example.invalid');
  const env = antigravityEnv('/isolated');
  expect(env.HOME).toBe('/isolated');
  expect(env.JETSKI_APP_DATA_DIR).toBeUndefined();
  expect(env.GOOGLE_GEMINI_BASE_URL).toBeUndefined();
});

it('plumbs only host-scoped attachment resolver settings through every tool-hosting path', async () => {
  const access: AttachmentAccess = {
    settings: { directory: '/host/attachments', sessionId: randomUUID() },
    resolve: () => {
      throw new Error('unused');
    },
  };
  expect(
    attachmentResolverSettingsSchema.safeParse({ ...access.settings, path: '/agent/path' }).success,
  ).toBe(false);
  expect(
    attachmentResolverSettingsSchema.safeParse({ ...access.settings, url: 'https://example.test' })
      .success,
  ).toBe(false);

  const codex = adapter('codex', {}, access) as any;
  const claude = adapter('claude', {}, access) as any;
  const grok = adapter('grok', {}, access) as any;
  const antigravity = adapter('antigravity', {}, access) as any;
  expect(codex.tools.attachmentAccess).toBe(access);
  expect(claude.attachments).toBe(access);
  expect(grok.attachments).toBe(access);
  expect(antigravity.attachments).toBe(access);

  const runtime = new IsolatedRuntime(
    {
      id: 'reviewer',
      provider: 'grok',
      enabled: true,
      instructions: '',
      fingerprint: 'test',
    },
    config,
    {},
    access,
  );
  const settings = await runtime.tools.mcpSettings('reviewer');
  expect(runtime.tools.attachmentAccess).toBe(access);
  expect(settings.attachmentStore).toEqual(access.settings);
  expect(settings.permissions).toEqual({ edits: false, commands: false, network: false });
  runtime.close();
});

// #105: the native compaction route is selected after every successful start,
// on the historical build and on uncatalogued newer ones. compact() validates
// the actual operation; a failed start leaves the route off.
it.each([
  'grok 1.0.13 (5e9a58528b76) [stable]',
  'grok 1.0.14 (unknown) [stable]',
  'grok 1.0.30 (04b7ffed98c6) [stable]',
  'grok 1.0.34 (3736acbc8658) [stable]',
  'grok 1.1.0 (0123abcd) [stable]',
  'grok 2.0.0 (ffffffff) [stable]',
])('selects Grok native compaction after startup on %s', async (version) => {
  fixture.version = version;
  const value = adapter('grok');
  expect(value.nativeCompaction).toBe(false);
  await value.start();
  expect(value.nativeCompaction).toBe(true);
  await value.close();
  expect(value.nativeCompaction).toBe(false);
});
it('leaves the Grok native route off when startup fails its policy checks', async () => {
  fixture.version = 'grok 2.0.0 (ffffffff) [stable]';
  fixture.badTools = true;
  const value = adapter('grok');
  await expect(value.start()).rejects.toThrow('unexpected tools');
  expect(value.nativeCompaction).toBe(false);
});

it('maps ordered required-message images for the observed Grok runtime, whatever the model', async () => {
  fixture.version = 'grok 1.0.13 (5e9a58528b76) [stable]';
  fixture.grokModel = 'grok-4.6';
  const bytes = tinyPng();
  const metadata = {
    id: 'att-0123456789abcdef0123456789abcdef',
    filename: 'fixture.png',
    mediaType: 'image/png' as const,
    byteSize: bytes.length,
    width: 1,
    height: 1,
  };
  const access: AttachmentAccess = {
    settings: {
      directory: '/host/attachments',
      sessionId: '00000000-0000-4000-8000-000000000001',
    },
    resolve: (id) => {
      expect(id).toBe(metadata.id);
      return { metadata, sha256: '0'.repeat(64), bytes };
    },
  };
  const value = adapter('grok', {}, access);
  await value.start();
  const imageInput = structuredClone(input);
  imageInput.messages[0]!.attachments = [metadata];
  await value.run(imageInput, () => {}, new AbortController().signal);
  expect(value.nativeInitialImages).toBe(true);
  expect(value.imageSupport!()).toMatchObject({
    initial: { available: true },
    retrieval: { available: true },
  });
  expect(fixture.lastGrokPrompt.slice(0, 2)).toEqual([
    {
      type: 'text',
      text: `Chittr image for message #m1, attachment ${metadata.id}.`,
    },
    { type: 'image', mimeType: 'image/png', data: bytes.toString('base64') },
  ]);
  expect(JSON.parse(fixture.sessionNew.mcpServers[0].args[1]).attachmentStore).toEqual(
    access.settings,
  );
  const oversized = structuredClone(imageInput);
  // 34 messages of 2 MiB pass the 64 MiB provider reader cap.
  oversized.context = Array.from({ length: 34 }, (_, index) => ({
    ...structuredClone(input.messages[0]!),
    id: `m${index + 2}`,
    sequence: index + 2,
    text: 'x'.repeat(2 * 1024 * 1024),
    roots: [`m${index + 2}`],
    attachments: undefined,
  }));
  oversized.messages[0]!.replyTo = oversized.context.map((message) => message.id);
  await expect(value.run(oversized, () => {}, new AbortController().signal)).rejects.toThrow(
    'provider frame limit',
  );

  expect(value.imageSupport!()).toMatchObject({
    initial: { available: false },
    retrieval: { available: false },
  });
  expect(value.initialImageSupport!()).toEqual(value.imageSupport!().initial);

  // #69: a version-only change keeps the same observed contract eligible. The
  // CLI identity is evidence and diagnostics, never a gate. #105: so is the
  // model, and the native compaction route is selected on this build too.
  fixture.version = 'grok 1.0.14 (unverified) [stable]';
  const newer = adapter('grok', {}, access);
  await newer.start();
  expect(newer.nativeInitialImages).toBe(true);
  expect(newer.imageSupport!()).toEqual({
    provider: 'grok',
    initial: { available: true, status: 'available' },
    retrieval: { available: true, status: 'available' },
  });
  expect(newer.nativeCompaction).toBe(true);
  fixture.grokModel = 'grok-other';
  const otherModel = adapter('grok', { model: 'grok-other' }, access) as GrokAdapter;
  await otherModel.start();
  expect(otherModel.nativeInitialImages).toBe(true);
  expect(otherModel.imageEvidence).toMatchObject({
    requestedModel: 'grok-other',
    observedModel: 'grok-other',
  });

  // Room permissions, skills and command mode never close a current build: the
  // default room (permissions off, skills on) is eligible.
  fixture.grokModel = 'grok-4.6';
  const defaults = createAdapter(
    {
      id: 'reviewer',
      provider: 'grok',
      enabled: true,
      instructions: '',
      fingerprint: 'default-room',
    },
    { ...config, skills: { enabled: true } },
    undefined,
    access,
  );
  adapters.push(defaults);
  await defaults.start();
  expect(defaults.imageSupport!().initial).toEqual({ available: true, status: 'available' });
  // Without room preflight the direct guard still rejects, as an invariant failure
  // that repeats the shared tuple diagnostic rather than a second explanation. The
  // legacy build keeps its restricted-room requirement.
  fixture.version = legacyRestrictedGrokBuild;
  const unavailable = createAdapter(
    {
      id: 'reviewer',
      provider: 'grok',
      enabled: true,
      instructions: '',
      fingerprint: 'mixed-room',
    },
    { ...config, skills: { enabled: true } },
    undefined,
    access,
  );
  adapters.push(unavailable);
  await unavailable.start();
  expect(unavailable.nativeInitialImages).toBe(false);
  expect(unavailable.initialImageSupport!()).toEqual({
    available: false,
    status: 'unsupported',
    reason: `Grok's verified initial-image tuple does not match: skills are enabled; the verified tuple requires skills disabled; observed model grok-4.6`,
  });
  fixture.lastGrokPrompt = undefined;
  const failure = unavailable.run(imageInput, () => {}, new AbortController().signal);
  await expect(failure).rejects.toThrow(
    'Invariant violation: Grok received initial images that room preflight should have rejected',
  );
  await expect(failure).rejects.toThrow('skills are enabled');
  await expect(failure).rejects.not.toThrow('CLI version is');
  await expect(failure).rejects.not.toThrow('unavailable for this Grok CLI version');
  // No prompt, so no pixels, reached the provider.
  expect(fixture.lastGrokPrompt).toBeUndefined();
});

it('explains every mismatched Grok tuple condition from live effective state', () => {
  const verified = {
    cliVersion: legacyRestrictedGrokBuild,
    requestedModel: 'provider default',
    observedModel: 'grok-4.6',
    permissions: { edits: false, commands: false, network: false },
    skillsEnabled: false,
    nativeInventoryVerified: true,
  };
  expect(grokInitialImageGate(verified)).toEqual({ available: true, status: 'available' });
  // The on-disk example room: explicit grok-4.6, every permission on, skills
  // default. #105: the explicit request is evidence, not a mismatch; the room
  // policy still is one for the legacy build.
  const gate = grokInitialImageGate({
    ...verified,
    requestedModel: 'grok-4.6',
    permissions: { edits: true, commands: true, network: true },
    skillsEnabled: true,
  });
  expect(gate.available).toBe(false);
  const reason = gate.available ? '' : gate.reason;
  expect(reason).toBe(
    "Grok's verified initial-image tuple does not match: " +
      'room permissions edits, commands and network are on; the verified tuple requires edits, commands and network off; ' +
      'skills are enabled; the verified tuple requires skills disabled; ' +
      'observed model grok-4.6',
  );
  expect(reason).not.toContain('CLI version');
  expect(reason).not.toContain('requested explicitly');
  const single = grokInitialImageGate({
    ...verified,
    permissions: { edits: false, commands: true, network: false },
  });
  expect(single.available ? '' : single.reason).toContain('room permission commands is on');
  // Requested and observed models vary independently; none of them is compared.
  for (const models of [
    { requestedModel: 'grok-3', observedModel: 'grok-3' },
    { requestedModel: 'grok-4.6', observedModel: 'grok-4.6' },
    { requestedModel: 'provider default', observedModel: 'grok-other' },
    { requestedModel: 'grok-4.6', observedModel: 'grok-5' },
  ])
    expect(grokInitialImageGate({ ...verified, ...models }), JSON.stringify(models)).toEqual({
      available: true,
      status: 'available',
    });
  // A missing model observation is still missing evidence.
  expect(grokInitialImageGate({ ...verified, observedModel: 'unavailable' })).toEqual({
    available: false,
    status: 'not_observed',
    reason: 'Grok initial images not observed: the session model has not been observed',
  });
});

it('keeps unverified Grok policy tuples unavailable for native images, with the model as evidence', async () => {
  fixture.version = 'grok 1.0.13 (5e9a58528b76) [stable]';
  const bytes = tinyPng();
  const metadata = {
    id: 'att-0123456789abcdef0123456789abcdef',
    filename: 'fixture.png',
    mediaType: 'image/png' as const,
    byteSize: bytes.length,
    width: 1,
    height: 1,
  };
  const access: AttachmentAccess = {
    settings: { directory: '/host/attachments', sessionId: randomUUID() },
    resolve: () => ({ metadata, sha256: '0'.repeat(64), bytes }),
  };
  const configurations = [
    {
      name: 'missing observed model',
      model: undefined,
      observed: undefined,
      room: config,
      status: 'not_observed' as const,
      reason: 'Grok initial images not observed: the session model has not been observed',
    },
    {
      name: 'skills enabled',
      model: undefined,
      observed: 'grok-4.6',
      room: { ...config, skills: { enabled: true } },
      status: 'unsupported' as const,
      reason:
        'skills are enabled; the verified tuple requires skills disabled; observed model grok-4.6',
    },
    {
      name: 'expanded room permissions with an explicit other model',
      model: 'grok-other',
      observed: 'grok-other',
      room: { ...config, permissions: { edits: true, commands: false, network: false } },
      status: 'unsupported' as const,
      reason:
        'room permission edits is on; the verified tuple requires edits, commands and network off; observed model grok-other',
    },
  ];
  for (const scenario of configurations) {
    fixture.grokModel = scenario.observed;
    const value = createAdapter(
      {
        id: 'reviewer',
        provider: 'grok',
        enabled: true,
        instructions: '',
        fingerprint: scenario.name,
        model: scenario.model,
      },
      scenario.room,
      undefined,
      access,
    );
    adapters.push(value);
    await value.start();
    expect(value.nativeInitialImages, scenario.name).toBe(false);
    expect(value.initialImageSupport!(), scenario.name).toEqual({
      available: false,
      status: scenario.status,
      reason:
        scenario.status === 'not_observed'
          ? scenario.reason
          : `Grok's verified initial-image tuple does not match: ${scenario.reason}`,
    });
  }
});

it('revokes the live image report when the Grok native process is interrupted', async () => {
  fixture.version = legacyRestrictedGrokBuild;
  fixture.grokModel = 'grok-4.6';
  const value = adapter('grok');
  await value.start();
  expect(value.imageSupport!().initial.available).toBe(true);
  await value.interrupt();
  expect(value.imageSupport!().initial.available).toBe(false);
  expect(value.imageSupport!().retrieval.available).toBe(false);
  expect(value.nativeInitialImages).toBe(false);
});

// #56 exercises the adapter boundary with host tools/skills enabled. Native
// permissions remain the same exact allowlist in both accepted room profiles.
it.each([false, true])(
  'keeps the native Grok policy isolated with host permissions=%s',
  async (enabled) => {
    fixture.version = 'grok 1.0.30 (04b7ffed98c6) [stable]';
    fixture.grokModel = 'grok-4.6';
    fixture.grokConfigOptions = [{ id: 'reasoning_effort', type: 'select', currentValue: 'high' }];
    const value = new GrokAdapter(
      {
        id: 'grok',
        provider: 'grok',
        enabled: true,
        instructions: '',
        fingerprint: 'policy',
        effort: enabled ? 'high' : undefined,
      },
      {
        ...config,
        permissions: { edits: enabled, commands: enabled, network: enabled },
        skills: { enabled },
        commandAccess: { mode: enabled ? 'sandboxed' : 'off', blockedBy: [] },
      },
    );
    adapters.push(value);
    await value.start();
    expect(value.imageSupport()).toMatchObject({
      initial: { available: true },
      retrieval: { available: true },
    });
    expect(value.nativeCompaction).toBe(true);
    expect(value.imageEvidence).toMatchObject({
      sessionId: 'grok-session',
      observedModel: 'grok-4.6',
      requestedEffort: enabled ? 'high' : 'provider default',
      observedEffort: 'high',
      nativeInventoryVerified: true,
    });
    expect(
      liveImageDriver(liveImageSelection(['--adapter', 'grok'])).policy(value, {
        ...config,
        permissions: { edits: enabled, commands: enabled, network: enabled },
        commandAccess: { mode: enabled ? 'sandboxed' : 'off', blockedBy: [] },
      }),
    ).toMatchObject({
      commandMode: enabled ? 'sandboxed' : 'off',
      commandModeSource: 'permissions.commands',
    });
    const proc = fixture.instances.at(-1);
    const profile = readFileSync(proc.args[proc.args.indexOf('--agent-profile') + 1], 'utf8');
    expect(profile).toContain('discoverSkills: false');
    expect(profile).toContain('injectDefaultTools: false');
    expect(profile).toContain('  - mcp__chittr__*');
    expect(proc.cwd).not.toBe(config.workspace);
    expect(proc.env.HOME).not.toBe(process.env.HOME);
    expect(readFileSync(join(proc.env.GROK_HOME, 'config.toml'), 'utf8')).toContain(
      'image_gen=false',
    );
    expect(JSON.parse(fixture.sessionNew.mcpServers[0].args[1])).toMatchObject({
      permissions: { edits: enabled, commands: enabled, network: enabled },
      commandMode: enabled ? 'sandboxed' : 'off',
    });
    for (const name of ['image_gen', 'run_command', 'read_file', 'other__read_attachment']) {
      proc.emit('message', {
        id: name,
        method: 'session/request_permission',
        params: {
          toolCall: { _meta: { 'x.ai/tool': { name } } },
          options: [{ kind: 'allow_once', optionId: 'allow' }],
        },
      });
      expect(fixture.sent.at(-1)).toMatchObject({
        id: name,
        result: { outcome: { outcome: 'cancelled' } },
      });
    }
    proc.emit('message', {
      method: 'session/update',
      params: { update: { _meta: { tools: ['image_gen'] } } },
    });
    expect(value.imageSupport()).toMatchObject({
      initial: { available: false },
      retrieval: { available: false },
    });
    expect(proc.closed).toBe(true);
  },
);
// #69 accepts effective command mode `trusted` under the observed isolated-room
// contract, on any well-formed CLI identity. The gate never sees how trust was
// granted: both valid sources resolve through the product resolver to the same
// tuple, and only byte-free evidence records the source. A synthetic source
// string stands in for the user-level file, so this launches no Grok process
// and neither reads nor modifies any real user config.
const trustedGrokRoom = (persistentSource: string | undefined, requested: boolean): RoomConfig => {
  const permissions = { edits: true, commands: true, network: true };
  return {
    ...config,
    permissions,
    skills: { enabled: true },
    commandAccess: resolveCommandAccess(
      { permissions, provenance: {} },
      persistentSource,
      requested,
    ),
  };
};
const trustedGrokAgent = {
  id: 'grok',
  provider: 'grok' as const,
  enabled: true,
  instructions: '',
  fingerprint: 'trusted-policy',
  effort: 'high',
};
const userLevelGrant = '/synthetic-home/.agents/chittr.yaml (trustedCommands.workspaces)';
const observedRoomContract = {
  policy: 'isolated-rooms-v1',
  isolatedRuntime: true,
  acpInitialized: true,
  subscriptionAuthenticated: true,
  roomMcpInventory: true,
  processLive: true,
};
it.each([
  ['--trusted-commands', undefined, true, '--trusted-commands', '1.0.30 (04b7ffed98c6)'],
  ['--trusted-commands', undefined, true, '--trusted-commands', '1.0.34 (3736acbc8658)'],
  [
    'user-level trustedCommands.workspaces',
    userLevelGrant,
    false,
    userLevelGrant,
    '1.0.30 (04b7ffed98c6)',
  ],
  [
    'user-level trustedCommands.workspaces',
    userLevelGrant,
    false,
    userLevelGrant,
    '9.8.7 (0a1b2c3d)',
  ],
])(
  'accepts Grok images under trusted command mode granted by %s and keeps the native policy isolated',
  async (_name, persistentSource, requested, source, build) => {
    const cliVersion = `grok ${build} [stable]`;
    fixture.version = cliVersion;
    fixture.grokModel = 'grok-4.6';
    fixture.grokConfigOptions = [{ id: 'reasoning_effort', type: 'select', currentValue: 'high' }];
    const room = trustedGrokRoom(persistentSource, requested);
    expect(room.commandAccess).toEqual({ mode: 'trusted', source, blockedBy: [] });
    const value = new GrokAdapter(trustedGrokAgent, room);
    adapters.push(value);
    await value.start();
    expect(value.imageSupport()).toEqual({
      provider: 'grok',
      initial: { available: true, status: 'available' },
      retrieval: { available: true, status: 'available' },
    });
    expect(value.nativeInitialImages).toBe(true);
    // The gate input carries the effective mode, the host-observed runtime
    // contract and no trust source. The identity is recorded, not compared.
    expect(value.initialImageTuple).toEqual({
      cliVersion,
      requestedModel: 'provider default',
      observedModel: 'grok-4.6',
      permissions: { edits: true, commands: true, network: true },
      skillsEnabled: true,
      commandMode: 'trusted',
      nativeInventoryVerified: true,
      roomContract: observedRoomContract,
    });
    expect(value.imageEvidence).toMatchObject({
      cliVersion,
      roomContract: observedRoomContract,
      sessionId: 'grok-session',
      observedModel: 'grok-4.6',
      requestedEffort: 'high',
      observedEffort: 'high',
      commandMode: 'trusted',
      commandModeSource: source,
      nativeInventoryVerified: true,
    });
    expect(
      liveImageDriver(liveImageSelection(['--adapter', 'grok'])).policy(value, room),
    ).toMatchObject({ commandMode: 'trusted', commandModeSource: source, trustGrant: source });
    // Trusted command mode changes the host run_command path only. The native
    // process keeps the same isolation, denied tools and disabled image_gen.
    const proc = fixture.instances.at(-1);
    const profile = readFileSync(proc.args[proc.args.indexOf('--agent-profile') + 1], 'utf8');
    expect(profile).toContain('discoverSkills: false');
    expect(profile).toContain('injectDefaultTools: false');
    expect(profile).toContain('  - mcp__chittr__*');
    expect(proc.cwd).not.toBe(config.workspace);
    expect(proc.env.HOME).not.toBe(process.env.HOME);
    expect(readFileSync(join(proc.env.GROK_HOME, 'config.toml'), 'utf8')).toContain(
      'image_gen=false',
    );
    expect(JSON.parse(fixture.sessionNew.mcpServers[0].args[1])).toMatchObject({
      permissions: { edits: true, commands: true, network: true },
      commandMode: 'trusted',
    });
    for (const name of ['image_gen', 'run_command', 'read_file', 'other__read_attachment']) {
      proc.emit('message', {
        id: name,
        method: 'session/request_permission',
        params: {
          toolCall: { _meta: { 'x.ai/tool': { name } } },
          options: [{ kind: 'allow_once', optionId: 'allow' }],
        },
      });
      expect(fixture.sent.at(-1)).toMatchObject({
        id: name,
        result: { outcome: { outcome: 'cancelled' } },
      });
    }
    proc.emit('message', {
      method: 'session/update',
      params: { update: { _meta: { tools: ['image_gen'] } } },
    });
    expect(value.imageSupport()).toMatchObject({
      initial: { available: false },
      retrieval: { available: false },
    });
    expect(value.imageEvidence.nativeInventoryVerified).toBe(false);
    expect(value.imageEvidence.roomContract).toEqual({
      ...observedRoomContract,
      processLive: false,
    });
    expect(proc.closed).toBe(true);
  },
);
it('keeps the exact 1.0.13 legacy identity restricted even when the full contract is observed', async () => {
  fixture.version = legacyRestrictedGrokBuild;
  fixture.grokModel = 'grok-4.6';
  const value = new GrokAdapter(trustedGrokAgent, trustedGrokRoom(undefined, true));
  adapters.push(value);
  await value.start();
  expect(value.imageEvidence.roomContract).toEqual(observedRoomContract);
  expect(value.initialImageTuple).toBeUndefined();
  expect(value.nativeInitialImages).toBe(false);
  expect(value.imageSupport()).toEqual({
    provider: 'grok',
    initial: {
      available: false,
      status: 'unsupported',
      reason:
        "Grok's verified initial-image tuple does not match: room permissions edits, commands and network are on; the verified tuple requires edits, commands and network off; skills are enabled; the verified tuple requires skills disabled; command mode is on; the verified tuple requires command mode off; observed model grok-4.6",
    },
    retrieval: {
      available: false,
      status: 'unsupported',
      reason:
        "Grok's verified retrieval tuple does not match: room permissions edits, commands and network are on; the verified tuple requires edits, commands and network off; skills are enabled; the verified tuple requires skills disabled; command mode is on; the verified tuple requires command mode off; observed model grok-4.6",
    },
  });
  expect(value.nativeCompaction).toBe(true);
});
it('never reports Grok images when subscription authentication is not observed', async () => {
  fixture.version = 'grok 1.0.34 (3736acbc8658) [stable]';
  fixture.grokModel = 'grok-4.6';
  fixture.auth = 'ApiKey';
  const value = new GrokAdapter(trustedGrokAgent, trustedGrokRoom(undefined, true));
  adapters.push(value);
  await expect(value.start()).rejects.toThrow('Sign in to Grok Build');
  expect(value.imageSupport()).toMatchObject({
    initial: { available: false, status: 'not_observed' },
    retrieval: { available: false, status: 'not_observed' },
  });
  expect(value.nativeInitialImages).toBe(false);
  expect(value.initialImageTuple).toBeUndefined();
});
// The contract flags are host-derived: each one follows a real start step, so a
// step that fails must reject start, close the process and leave no tuple.
const roomTools = [
  'read_file',
  'list_files',
  'write_file',
  'run_command',
  'fetch_url',
  'read_conversation',
  'read_attachment',
].map((name) => ({ name, enabled: true }));
const mcpServer = (tools = roomTools, name = 'chittr', status = 'ready') => ({
  name,
  session: { status, tools },
});
it.each([
  ['ACP initialization fails', { grokInitializeError: true }, 'ACP initialize failed'],
  [
    'the native inventory is never reported',
    { grokNoInventory: true },
    'Grok did not report its effective tool inventory',
  ],
  [
    'an extra MCP server is loaded',
    { grokMcpServers: [mcpServer(), mcpServer(roomTools, 'other')] },
    'Grok loaded an unexpected MCP configuration',
  ],
  [
    'the MCP server has another name',
    { grokMcpServers: [mcpServer(roomTools, 'other')] },
    'Grok loaded an unexpected MCP configuration',
  ],
  [
    'no MCP server is loaded',
    { grokMcpServers: [] },
    'Grok loaded an unexpected MCP configuration',
  ],
  [
    'a room tool is missing',
    { grokMcpServers: [mcpServer(roomTools.slice(1))] },
    'Grok did not connect all room tools',
  ],
  [
    'an extra MCP tool is enabled',
    { grokMcpServers: [mcpServer([...roomTools, { name: 'image_gen', enabled: true }])] },
    'Grok did not connect all room tools',
  ],
  [
    'a room tool is disabled',
    {
      grokMcpServers: [
        mcpServer(roomTools.map((tool, index) => ({ ...tool, enabled: index !== 0 }))),
      ],
    },
    'Grok did not connect all room tools',
  ],
  [
    'the MCP session failed',
    { grokMcpServers: [mcpServer(roomTools, 'chittr', 'failed')] },
    'Grok could not connect the room MCP tools',
  ],
])(
  'observes no Grok runtime contract and no image path when %s',
  async (_name, failure, message) => {
    fixture.version = 'grok 1.0.34 (3736acbc8658) [stable]';
    fixture.grokModel = 'grok-4.6';
    Object.assign(fixture, failure);
    const value = new GrokAdapter(trustedGrokAgent, trustedGrokRoom(undefined, true));
    adapters.push(value);
    await expect(value.start()).rejects.toThrow(message);
    expect(fixture.instances.at(-1).closed).toBe(true);
    expect(value.imageSupport()).toMatchObject({
      initial: { available: false, status: 'not_observed' },
      retrieval: { available: false, status: 'not_observed' },
    });
    expect(value.nativeInitialImages).toBe(false);
    expect(value.initialImageTuple).toBeUndefined();
    expect(value.imageEvidence.roomContract).toBeUndefined();
  },
);
it('fails Grok start on an unexpected native inventory in a trusted-command room, with no degraded image support', async () => {
  fixture.version = 'grok 1.0.34 (3736acbc8658) [stable]';
  fixture.grokModel = 'grok-4.6';
  fixture.badTools = true;
  const value = new GrokAdapter(trustedGrokAgent, trustedGrokRoom(undefined, true));
  adapters.push(value);
  await expect(value.start()).rejects.toThrow('unexpected tools');
  expect(value.imageSupport()).toMatchObject({
    initial: { available: false },
    retrieval: { available: false },
  });
  expect(value.nativeInitialImages).toBe(false);
  expect(value.initialImageTuple).toBeUndefined();
});
it('does not infer active Grok effort from the requested flag or supported-efforts catalogue', async () => {
  fixture.version = 'grok 1.0.30 (04b7ffed98c6) [stable]';
  fixture.grokModel = 'grok-4.6';
  const value = adapter('grok', { effort: 'high' }) as GrokAdapter;
  await value.start();
  expect(value.imageEvidence).toMatchObject({
    requestedEffort: 'high',
    observedEffort: 'unknown',
    effortObservationSource: 'unknown',
  });
  expect(value.imageSupport().initial.available).toBe(true);
});
