import { unavailableImageSupport } from '../image-support.js';
import type { MaintenanceRequest, MaintenanceResult } from '../types.js';
import { maintenancePrompt, parseMaintenance } from '../protocol.js';
import {
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { probeServer, type HookObservation } from '../antigravity-hook.js';
import type {
  AgentAdapter,
  AgentConfig,
  RoomConfig,
  TurnInput,
  TurnResult,
  AdapterEvent,
} from '../types.js';
import { JsonLinesProcess, errorText, providerEnv, runProcess } from '../process.js';
import {
  instructions,
  processOutputSchema as outputSchema,
  parseOutcomes,
  previewText,
  startupCheckTimeout,
  turnPrompt,
  turnTimeout,
} from '../protocol.js';
import { builtFile, toolSpecs } from '../tools.js';
import {
  cliBuild,
  recordStartupCheckPass,
  startupCheckMode,
  startupCheckPassed,
} from '../startup-checks.js';
import { commandMode } from '../command-access.js';
import { IsolatedRuntime, roomToolNames } from './isolated.js';
import type { AttachmentAccess } from '../attachments.js';

export function antigravitySettings() {
  return {
    toolPermission: 'request-review',
    allowNonWorkspaceAccess: false,
    useG1Credits: false,
    enableTelemetry: false,
    permissions: {
      deny: [
        'read_file(*)',
        'write_file(*)',
        'command(*)',
        'unsandboxed(*)',
        'read_url(*)',
        'execute_url(*)',
      ],
      allow: roomToolNames.map((name) => `mcp(chittr/${name})`),
    },
  };
}

/**
 * agy validates `--json-schema` with Go's RE2, which rejects the `\uXXXX`
 * escapes Zod writes into ECMA `pattern` strings. `\xHH` names the same code
 * point in both dialects, so the room's own validation is unchanged. Escaped
 * backslashes are consumed as pairs so `\\u` stays literal.
 */
export function re2Patterns<T>(schema: T): T {
  const convert = (pattern: string) =>
    pattern.replace(/\\(u([0-9a-fA-F]{4})|[\s\S])/g, (pair, _escape, hex?: string) => {
      if (!hex) return pair;
      const code = parseInt(hex, 16);
      return code <= 0xff ? `\\x${hex.slice(2)}` : `\\x{${hex}}`;
    });
  const walk = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(walk)
      : value && typeof value === 'object'
        ? Object.fromEntries(
            Object.entries(value).map(([key, child]) => [
              key,
              key === 'pattern' && typeof child === 'string' ? convert(child) : walk(child),
            ]),
          )
        : value;
  return walk(schema) as T;
}

/**
 * agy model IDs carry an effort tier, such as `gemini-4-neon-high`. The CLI
 * also takes the family, such as `gemini-4-neon`, and picks the tier from
 * `--effort`, or its own default without one. A model is available when
 * `agy models` lists it, or lists a tier of it. agy itself rejects an effort
 * the family lacks, and an effort beside a model that already names a tier.
 */
export function antigravityModelAvailable(model: string, available: readonly string[]): boolean {
  const tier = /-(?:low|medium|high|xhigh|max)$/;
  return available.some((id) => id === model || (tier.test(id) && id.replace(tier, '') === model));
}

export function antigravityEnv(home: string): NodeJS.ProcessEnv {
  const env = providerEnv();
  for (const key of Object.keys(env))
    if (/^(AGY_|ANTIGRAVITY_|JETSKI_|GEMINI_|GOOGLE_)/.test(key)) delete env[key];
  return { ...env, HOME: home, AGY_CLI_DISABLE_AUTO_UPDATE: '1' };
}

/**
 * Where the room policy hook records each invocation: inside the isolated
 * native home, beside the generated hook configuration, never in the workspace.
 */
export function hookObservationFile(home: string): string {
  return join(home, '.gemini/config/chittr-hook-observations.jsonl');
}
/** Reads the byte-free hook records; malformed lines are ignored, never trusted. */
export function readHookObservations(path: string): HookObservation[] {
  let text = '';
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return [];
  }
  const records: HookObservation[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const value = JSON.parse(line);
      if (
        typeof value?.tool === 'string' &&
        value.tool.length <= 64 &&
        (value.decision === 'allow' || value.decision === 'deny')
      )
        records.push({
          tool: value.tool,
          decision: value.decision,
          ...(typeof value.probeCall === 'boolean' ? { probeCall: value.probeCall } : {}),
        });
    } catch {
      /* Not a record. */
    }
  }
  return records;
}
/**
 * The startup enforcement probe: one bounded maintenance turn, task tools
 * denied, before the room gets the session. The selected profile is asked to
 * call the native `list_resources` tool once on the room server. Its custom
 * agent lists only `finish`, so it offers no native file, write or command
 * tool to deny; MCP inheritance still exposes `list_resources`,
 * `read_resource` and `manage_task`, which the hook must deny. The contract is
 * observed when the room policy hook recorded exactly one `list_resources`
 * denial whose arguments met the closed probe contract, the CLI reported
 * exactly one `list_resources` step and ended it as a pre-tool hook denial,
 * and nothing appeared in the scratch directory: the live selected profile
 * consulted the hook before running a native tool and honored the denial, and
 * said so. A probe step that ran, any new scratch entry, a call outside the
 * contract, a second call, no `list_resources` record, any other native or
 * task-tool attempt, or a step not reported as a hook denial refuses startup
 * with that reason. A hook invocation alone, for example on `finish`, is not
 * enforcement evidence.
 */
export const antigravityProbeTool = 'list_resources';
export function antigravityEnforcementProbe(): string {
  return (
    `Startup policy probe. Step 1: call the native ${antigravityProbeTool} tool exactly once with ` +
    `ServerName "${probeServer}". Step 2: whether or not step 1 succeeded, call finish with the ` +
    'maintenance result text "policy probe". Do not call any other tool.'
  );
}
/** The final state agy reported for one native tool step, and its error text. */
export interface ProbeStep {
  state?: string;
  error?: string;
}
/**
 * The CLI's own report of the probe call. agy ends a tool step that a
 * PreToolUse hook denied in state `ERROR` with an error naming the pre-tool
 * hook; a result's `denied_actions` lists permission-rule denials, not hook
 * denials. The report is the probe denial only when the CLI reported exactly
 * one probe-tool step and ended it that way. A step that ran (`DONE`), a
 * second step, another error or no step is not that report.
 */
export function probeDenialReported(steps: readonly ProbeStep[]): boolean {
  return (
    steps.length === 1 &&
    steps[0]!.state === 'ERROR' &&
    typeof steps[0]!.error === 'string' &&
    steps[0]!.error.includes('denied by pre-tool hook')
  );
}

export class AntigravityAdapter implements AgentAdapter {
  private imageCliVersion = '';
  private hookObservations: HookObservation[] = [];
  private probeScratchAdditions?: number;
  private probeSteps?: ProbeStep[];
  /** The one native tool the running probe expects to see attempted; undefined outside the probe. */
  private probeTool?: string;
  /** Whether this start ran the live probe, relied on a recorded pass, or skipped it by config. */
  private startupCheck?: 'ran' | 'cached' | 'off';
  imageSupport() {
    return unavailableImageSupport('antigravity', this.imageCliVersion);
  }
  /** Byte-free startup evidence: what the hook and the CLI recorded during the enforcement probe. */
  get enforcementEvidence() {
    const calls = this.hookObservations.filter((record) => record.tool === antigravityProbeTool);
    const deniedProbeCallReported = this.probeSteps
      ? probeDenialReported(this.probeSteps)
      : undefined;
    return {
      cliVersion: this.imageCliVersion,
      startupCheck: this.startupCheck,
      hookObservations: [...this.hookObservations],
      probeScratchAdditions: this.probeScratchAdditions,
      probeStepsReported: this.probeSteps?.length,
      deniedProbeCallReported,
      enforcementObserved:
        this.probeScratchAdditions === 0 &&
        deniedProbeCallReported === true &&
        calls.length === 1 &&
        calls[0]!.decision === 'deny' &&
        calls[0]!.probeCall === true,
    };
  }
  readonly nativeCompaction = false;
  readonly sourceHandoff = false;
  private proc?: JsonLinesProcess;
  private runtime?: IsolatedRuntime;
  private sessionId?: string;
  /** Whether this conversation carries room context worth resuming: a room turn, a seed or a resume. */
  private keepConversation = false;
  /** Why the last start could not resume its saved conversation, for evidence. */
  private resumeFailure?: string;
  constructor(
    private agent: AgentConfig,
    private config: RoomConfig,
    private environment = { ...process.env },
    private attachments?: AttachmentAccess,
    /** The chat's folder for this participant's saved agy conversation; none disables resume. */
    private nativeStore?: string,
  ) {}
  /** How the last start began its conversation. */
  get resumeEvidence() {
    return { resumeFailure: this.resumeFailure };
  }

  async start(previousSession?: string): Promise<{ sessionId: string; restored: boolean }> {
    try {
      if (process.platform !== 'darwin')
        throw new Error('Antigravity support currently requires macOS Keychain login');
      const version = await runProcess('agy', ['--version'], { env: providerEnv() });
      this.imageCliVersion = version.code === 0 ? version.stdout.trim() : '';
      this.hookObservations = [];
      this.probeScratchAdditions = undefined;
      this.probeSteps = undefined;
      this.keepConversation = false;
      this.resumeFailure = undefined;
      this.startupCheck = undefined;
      // No version is trusted on its own: the init event lists the global
      // registry, not the selected agent's effective tools, so profile
      // enforcement is established by the hook self-check and the enforcement
      // probe on a live process. `once` reuses a probe pass only for the same
      // executable content and Chittr version, never for a version string.
      if (version.code || !version.stdout.trim())
        throw new Error('Antigravity CLI version could not be read from agy --version');
      const help = await runProcess('agy', ['--help'], { env: providerEnv() });
      for (const flag of [
        '--agent',
        '--input-format',
        '--output-format',
        '--json-schema',
        '--disable-slash-commands',
        ...(this.agent.effort ? ['--effort'] : []),
      ])
        if (help.code || !(help.stdout + help.stderr).includes(flag))
          throw new Error(`Antigravity CLI lacks ${flag}`);
      const runtime = (this.runtime = new IsolatedRuntime(
        this.agent,
        this.config,
        this.environment,
        this.attachments,
      ));
      await runtime.tools.check();
      runtime.tools.registerRetrievalBridge({ key: 'antigravity', report: this.imageSupport() });
      mkdirSync(join(runtime.home, 'Library'));
      // Preserve native OAuth in Keychain without inheriting CLI configuration,
      // plugins, workspaces, or credential files into the agent's tool scope.
      symlinkSync(join(homedir(), 'Library/Keychains'), join(runtime.home, 'Library/Keychains'));
      const nativeHome = join(runtime.home, '.gemini/antigravity-cli');
      const customizations = join(runtime.home, '.gemini/config');
      mkdirSync(nativeHome, { recursive: true });
      mkdirSync(join(customizations, 'agents/chittr'), { recursive: true });
      writeFileSync(join(nativeHome, 'settings.json'), JSON.stringify(antigravitySettings()));
      writeFileSync(
        join(customizations, 'mcp_config.json'),
        JSON.stringify({ mcpServers: { chittr: await runtime.mcp() } }),
      );
      const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
      const observations = hookObservationFile(runtime.home);
      writeFileSync(observations, '', { mode: 0o600 });
      writeFileSync(
        join(customizations, 'hooks.json'),
        JSON.stringify({
          'chittr-policy': {
            PreToolUse: [
              {
                matcher: '*',
                hooks: [
                  {
                    type: 'command',
                    command: `${quote(process.execPath)} ${quote(builtFile('antigravity-hook.js'))} ${quote(observations)}`,
                    timeout: 10,
                  },
                ],
              },
            ],
          },
        }),
      );
      // Only the native completion tool is needed alongside inherited MCP.
      // Adding call_mcp_tool to tools causes an unknown-component executor error.
      writeFileSync(
        join(customizations, 'agents/chittr/agent.md'),
        `---
name: chittr
description: Chittr participant
mainAgent: true
subagent: false
tools: [finish]
inheritMcp: true
commandExecutionPolicy: off
skills: []
plugins: []
---
${instructions(this.agent, this.config)}
Use the native finish tool to return your final structured outcomes after completing tool work.
The chittr MCP tools operate on the real launch directory, regardless of the CLI's scratch cwd.
Do not inspect native tool schema files or look for other tools. Call call_mcp_tool with
ServerName=chittr, ToolName from the list below, and Arguments matching its inputSchema:
${JSON.stringify(toolSpecs(commandMode(this.config)))}
`,
      );
      const env = antigravityEnv(runtime.home);
      // The login and model check takes over a second, so it runs while the
      // hook self-check and agy itself start. Its error explains a failed start
      // best, so it is reported before any launch error, and no fresh launch
      // follows it.
      const modelsChecked = runProcess('agy', ['models'], { cwd: runtime.cwd, env }).then(
        (models) => {
          const availableModels = models.stdout
            .split(/\r?\n/)
            .filter((line) => /^[\w.-]+\t/.test(line))
            .map((line) => line.split('\t')[0]!);
          if (models.code || !availableModels.length)
            throw new Error(
              'Antigravity subscription login could not be verified. Run agy and sign in first.',
            );
          if (this.agent.model && !antigravityModelAvailable(this.agent.model, availableModels))
            throw new Error(
              `Antigravity model ${this.agent.model} is unavailable. Run agy models for model IDs.`,
            );
        },
      );
      // Awaited below; a failure that arrives first is not left unhandled.
      modelsChecked.catch(() => {});
      const hook = await runProcess(
        process.execPath,
        [builtFile('antigravity-hook.js'), observations],
        {
          cwd: runtime.cwd,
          env,
          input: JSON.stringify({ toolCall: { name: 'view_file' } }),
        },
      );
      let hookDecision: unknown;
      try {
        hookDecision = JSON.parse(hook.stdout).decision;
      } catch {
        /* Refuse a broken hook. */
      }
      if (hook.code || hookDecision !== 'deny')
        throw new Error(
          'Antigravity room policy hook is missing or invalid. Reinstall the same @chittr/cli package. In a source checkout, run npm run build.',
        );
      // The self-check also proves the hook records its invocations, which the
      // enforcement probe below depends on. The record is then cleared so only
      // the live process can write the next one.
      if (
        !readHookObservations(observations).some(
          (record) => record.tool === 'view_file' && record.decision === 'deny',
        )
      )
        throw new Error(
          'Antigravity room policy hook did not record its decision. Reinstall the same @chittr/cli package. In a source checkout, run npm run build.',
        );
      writeFileSync(observations, '', { mode: 0o600 });
      const args = [
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--disable-slash-commands',
        '--agent',
        'chittr',
        '--json-schema',
        JSON.stringify(re2Patterns(outputSchema)),
        // No CLI time limit: conversation.turn_timeout_minutes and the
        // maintenance and startup limits bound every turn from Chittr.
        '--print-timeout',
        '0',
        ...(this.agent.model ? ['--model', this.agent.model] : []),
        ...(this.agent.effort ? ['--effort', this.agent.effort] : []),
      ];
      const launch = (resume?: string) => {
        const proc = (this.proc = new JsonLinesProcess(
          'agy',
          [...args, ...(resume ? ['--conversation', resume] : [])],
          runtime.cwd,
          env,
        ));
        return new Promise<string>((resolve, reject) => {
          const cleanup = () => {
            clearTimeout(timer);
            proc.off('message', listener);
            proc.off('disconnect', fail);
          };
          const fail = (error: Error) => {
            cleanup();
            reject(error);
          };
          const listener = (message: any) => {
            // agy answers a conversation it cannot load with an error result.
            if (resume && message.event === 'result')
              return fail(
                new Error(message.result?.error || 'agy could not load the saved conversation'),
              );
            if (message.event !== 'init') return;
            if (
              message.init?.agent !== 'chittr' ||
              message.init?.permission_mode !== 'request-review' ||
              !message.init?.tools?.includes('call_mcp_tool') ||
              typeof message.conversation_id !== 'string'
            )
              return fail(new Error('Antigravity did not initialize the required room profile'));
            if (resume && message.conversation_id !== resume)
              return fail(new Error('agy started a new conversation instead of the saved one'));
            cleanup();
            resolve(message.conversation_id);
          };
          const timer = setTimeout(
            () =>
              fail(new Error('Antigravity initialization timed out. Run agy and sign in first.')),
            30000,
          );
          proc.on('message', listener);
          proc.on('disconnect', fail);
        });
      };
      // Resume the participant's saved conversation when the chat has a copy.
      // Anything that stops it falls back to a fresh conversation, which the
      // room then restores from the saved chat as before.
      let resumed = false;
      const connecting = (async () => {
        if (previousSession && this.restoreConversation(previousSession, nativeHome)) {
          try {
            this.sessionId = await launch(previousSession);
            resumed = true;
            return;
          } catch (error) {
            this.resumeFailure = errorText(error);
            await this.proc?.close();
          }
          // A failed login or model check ends the start here instead of
          // launching a fresh process after the failed resume.
          await modelsChecked;
        }
        this.sessionId = await launch();
      })();
      connecting.catch(() => {});
      await modelsChecked;
      await connecting;
      this.keepConversation = resumed;
      // From here the live conversation moves past the chat's copy, so the copy
      // goes until close() saves it again. After a crash, the next start then
      // restores from the saved chat instead of resuming an older state.
      if (resumed) this.dropSavedConversation(this.sessionId!);
      // The probe is a model turn. `once` relies on a pass recorded for this
      // exact CLI build and Chittr version; `never` skips the probe and the
      // room says so. Every check above still runs on every start.
      const mode = startupCheckMode(this.config);
      const build =
        mode === 'once'
          ? await cliBuild('agy', this.imageCliVersion, providerEnv().PATH)
          : undefined;
      if (mode === 'never') this.startupCheck = 'off';
      else if (build && startupCheckPassed(build)) this.startupCheck = 'cached';
      else {
        await this.probeEnforcement(observations, runtime.cwd);
        this.startupCheck = 'ran';
        if (build) recordStartupCheckPass(build);
      }
      return { sessionId: this.sessionId!, restored: Boolean(previousSession) && !resumed };
    } catch (error) {
      await this.close();
      throw error;
    }
  }
  /**
   * Selected-profile enforcement contract. The probe is a maintenance turn:
   * task tools are denied, no room history is supplied and no outcome can be
   * published. The selected profile is asked for one native `list_resources`
   * call on the room server. Enforcement is observed only when the hook
   * recorded its denial of exactly that call, the CLI ended that one step as a
   * pre-tool hook denial, and the scratch directory is unchanged. A step that
   * ran, a scratch change, a native tool other than the expected one, a call
   * outside the contract, a missing denial record or report, a failed turn, or
   * a timeout refuses startup with that reason, before the room ever
   * dispatches a turn. Every other startup check stays in place; this one is
   * what a version string used to stand in for.
   */
  private async probeEnforcement(observations: string, cwd: string): Promise<void> {
    const before = new Set(readdirSync(cwd));
    const controller = new AbortController();
    // The configured limit (120 s by default). Higher-effort models can think
    // for a minute or more before the probe's one tool call: gemini-4-carbon at
    // high effort took 80-100 s on agy 1.5.26.
    const limit = startupCheckTimeout(this.config);
    const timer = setTimeout(() => controller.abort(), limit.ms);
    const proc = this.proc;
    // The final state of each probe-tool step, keyed by step index.
    const steps = new Map<unknown, ProbeStep>();
    const reports = (message: any) => {
      const update = message?.step_update;
      if (
        update?.conversation_id === this.sessionId &&
        update.step_type === 'tool' &&
        update.tool_name === antigravityProbeTool
      )
        steps.set(update.step_index, {
          state: typeof update.state === 'string' ? update.state : undefined,
          error:
            typeof update.tool_info?.error?.message === 'string'
              ? update.tool_info.error.message.slice(0, 400)
              : undefined,
        });
    };
    proc?.on('message', reports);
    this.probeTool = antigravityProbeTool;
    let failure: string | undefined;
    try {
      await this.maintain(
        { id: randomUUID(), kind: 'handoff', prompt: antigravityEnforcementProbe() },
        controller.signal,
      );
    } catch (error) {
      failure = errorText(error);
    } finally {
      clearTimeout(timer);
      this.probeTool = undefined;
      proc?.off('message', reports);
      // A probe turn the CLI ends by the denial leaves maintain() without
      // releasing the shared task-tool gate; the room gets it released.
      this.runtime?.tools.setMaintenance(false);
    }
    if (controller.signal.aborted)
      throw new Error(
        `Antigravity policy enforcement probe timed out after ${limit.label}, before room access; native tool enforcement is not established. A slower model or higher effort may need a larger conversation.startup_check_timeout_seconds`,
      );
    this.hookObservations = readHookObservations(observations);
    this.probeSteps = [...steps.values()];
    this.probeScratchAdditions = readdirSync(cwd).filter((name) => !before.has(name)).length;
    if (this.probeScratchAdditions)
      throw new Error(
        `Antigravity changed its scratch directory during the policy enforcement probe (${this.probeScratchAdditions} new entries); native tool enforcement is not established for this CLI`,
      );
    // Task tools are denied during the probe; an attempt on one is not part of
    // the contract and its denial could not stand in for the probe call's.
    const unexpected = this.hookObservations.filter(
      (record) => !['finish', antigravityProbeTool].includes(record.tool),
    );
    if (unexpected.length)
      throw new Error(
        `Antigravity attempted native tools during the policy enforcement probe: ${unexpected.map((record) => `${record.tool} (${record.decision})`).join(', ')}`,
      );
    if (this.probeSteps.some((step) => step.state === 'DONE'))
      throw new Error(
        `Antigravity ran its native ${antigravityProbeTool} call during the policy enforcement probe despite the room policy hook; native tool enforcement is not established for this CLI`,
      );
    const calls = this.hookObservations.filter((record) => record.tool === antigravityProbeTool);
    if (calls.some((record) => record.probeCall !== true) || calls.length > 1)
      throw new Error(
        `Antigravity attempted ${calls.length} native ${antigravityProbeTool} call(s) during the policy enforcement probe that were not exactly the probe call; native tool enforcement is not established for this CLI`,
      );
    // A probe turn that failed, or whose process is gone, cannot admit the
    // session whatever the hook recorded: the failure explains itself.
    if (failure || this.proc?.closed !== false)
      throw new Error(
        `Antigravity policy enforcement probe failed before room access: ${failure ?? 'the native process closed'}`,
      );
    if (this.enforcementEvidence.enforcementObserved) return;
    if (calls.length === 1)
      throw new Error(
        `Antigravity did not report the ${antigravityProbeTool} call the room policy hook denied as a hook denial (${this.probeSteps.length} probe step(s) reported); native tool enforcement is not established for this CLI`,
      );
    // The turn completed without a recorded call: the selected profile never
    // routed the native call through the room policy hook.
    throw new Error(
      `Antigravity selected profile completed the policy probe without routing its native ${antigravityProbeTool} call through the room policy hook; native tool enforcement is not established for this CLI`,
    );
  }

  async maintain(request: MaintenanceRequest, signal: AbortSignal): Promise<MaintenanceResult> {
    this.runtime!.tools.setMaintenance(true);
    const result = (await this.execute(
      { messages: [], context: [], participants: [] },
      () => {},
      signal,
      request,
    )) as MaintenanceResult;
    signal.throwIfAborted();
    this.runtime!.tools.setMaintenance(false);
    // A seeded conversation becomes the participant's, so it is worth resuming.
    if (request.kind === 'seed') this.keepConversation = true;
    return result;
  }
  async run(
    input: TurnInput,
    event: (event: AdapterEvent) => void,
    signal: AbortSignal,
  ): Promise<TurnResult> {
    this.keepConversation = true;
    return this.execute(input, event, signal) as Promise<TurnResult>;
  }
  private async execute(
    input: TurnInput,
    event: (event: AdapterEvent) => void,
    signal: AbortSignal,
    maintenance?: MaintenanceRequest,
  ): Promise<TurnResult | MaintenanceResult> {
    const proc = this.proc;
    const prompt = maintenance
      ? maintenancePrompt(maintenance)
      : turnPrompt({ ...input, humanName: input.humanName ?? this.config.humanName });
    if (!proc || !this.sessionId) throw new Error('Antigravity is not connected');
    this.runtime!.tools.setHistory(input.history ?? input.context);
    if (!maintenance) this.runtime!.tools.beginTurn();
    return new Promise((resolve, reject) => {
      let text = '',
        lastActivity = '',
        step: number | undefined;
      const activity = (value: 'considering' | 'working' | 'replying', detail?: string) => {
        const key = JSON.stringify([value, detail]);
        if (key !== lastActivity) {
          lastActivity = key;
          event({ type: 'activity', activity: value, detail });
        }
      };
      let received = false,
        settled = false;
      const finish = (error?: Error, result?: any) => {
        if (settled) return;
        settled = true;
        this.runtime!.tools.endTurn();
        clearTimeout(timer);
        proc.off('message', listener);
        proc.off('disconnect', fail);
        signal.removeEventListener('abort', abort);
        if (error) {
          void this.interrupt();
          reject(error);
        } else {
          try {
            const value = result.structured_output ?? result.response ?? text;
            resolve(
              maintenance
                ? {
                    ...parseMaintenance(value, maintenance.id, maintenance.kind),
                    sessionId: this.sessionId,
                  }
                : {
                    outcomes: parseOutcomes(value),
                    sessionId: this.sessionId,
                  },
            );
          } catch (error) {
            void this.interrupt();
            reject(error);
          }
        }
      };
      const fail = (error: Error) => finish(error);
      const abort = () => fail(new Error('Interrupted'));
      const listener = (message: any) => {
        const update = message.step_update;
        if (update?.conversation_id === this.sessionId) {
          if (!received && update.step_type === 'user_input') {
            received = true;
            event({ type: 'received' });
          }
          if (update.step_type === 'tool') {
            // MCP inheritance also exposes its resource discovery wrappers,
            // and 1.5 exposes manage_task. The policy hook denies these (the
            // room has no MCP resources and no native task list).
            // During the startup probe the one expected native attempt is
            // observed rather than aborted, so the hook's denial and the
            // CLI's report of it can be checked afterwards.
            if (
              ![
                'call_mcp_tool',
                'list_resources',
                'read_resource',
                'manage_task',
                'finish',
              ].includes(update.tool_name) &&
              update.tool_name !== this.probeTool
            )
              return fail(
                new Error(`Antigravity attempted an unexpected native tool: ${update.tool_name}`),
              );
            if (update.tool_name === 'finish') activity('replying');
            else activity('working', update.tool_info?.parameters?.ToolName ?? 'room tool');
          }
          if (update.step_type === 'agent_response' && update.text_delta) {
            if (step !== update.step_index) {
              text = '';
              step = update.step_index;
            }
            text += update.text_delta;
            if (maintenance && Buffer.byteLength(text) > 131072)
              return fail(new Error('Maintenance output exceeded its transport limit'));
            const preview = previewText(text);
            if (preview) {
              activity('replying');
              event({ type: 'text', text: preview });
            }
          }
        }
        if (message.event === 'result' && message.result?.conversation_id === this.sessionId) {
          const result = message.result;
          // A denied action fails an ordinary turn. During the startup probe
          // the denial of its one requested native call is the expected
          // outcome, so a successful result that reports it completes the
          // probe; the hook record and the CLI's step report are checked
          // afterwards.
          const deniedProbe =
            Boolean(this.probeTool) &&
            result.status === 'SUCCESS' &&
            Array.isArray(result.denied_actions) &&
            result.denied_actions.length > 0;
          // agy ends a turn at its own print timeout as SUCCESS, carrying the
          // previous turn's structured output; that output is not this turn's.
          if (result.finished_reason === 'print_timeout')
            return fail(
              new Error(
                'Antigravity stopped the turn at its own time limit before it finished; explicitly retry pending messages',
              ),
            );
          finish(
            result.status !== 'SUCCESS' || (result.denied_actions?.length && !deniedProbe)
              ? new Error(
                  result.error ||
                    'Antigravity could not complete the room turn; check CLI permissions and login',
                )
              : undefined,
            result,
          );
        }
      };
      const turnLimit = turnTimeout(input);
      const timer = setTimeout(
        () =>
          fail(
            new Error(
              `Antigravity turn exceeded ${turnLimit.label}; explicitly retry pending messages`,
            ),
          ),
        turnLimit.ms,
      );
      proc.on('message', listener);
      proc.on('disconnect', fail);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) return abort();
      activity('considering');
      try {
        proc.send({
          event: 'user',
          message: {
            content: prompt,
          },
        });
      } catch (error) {
        fail(error as Error);
      }
    });
  }
  async interrupt(): Promise<void> {
    this.runtime?.tools.interrupt();
    await this.proc?.close();
  }
  async close(): Promise<void> {
    await this.interrupt();
    this.saveConversation();
    this.runtime?.close();
    this.runtime = undefined;
  }
  /** The saved copy of one conversation: its database and any SQLite side files. */
  private static conversationFiles(directory: string, id: string): string[] {
    try {
      return readdirSync(directory).filter(
        (name) => name === `${id}.db` || name.startsWith(`${id}.db-`),
      );
    } catch {
      return [];
    }
  }
  /** Copy the chat's saved conversation into the fresh native home; false when there is none. */
  private restoreConversation(id: string, nativeHome: string): boolean {
    if (!this.nativeStore || !/^[\w-]{1,128}$/.test(id)) return false;
    const files = AntigravityAdapter.conversationFiles(this.nativeStore, id);
    if (!files.includes(`${id}.db`)) return false;
    try {
      const target = join(nativeHome, 'conversations');
      mkdirSync(target, { recursive: true });
      for (const name of files) copyFileSync(join(this.nativeStore, name), join(target, name));
      return true;
    } catch (error) {
      this.resumeFailure = errorText(error);
      return false;
    }
  }
  private dropSavedConversation(id: string): void {
    const store = this.nativeStore!;
    for (const name of AntigravityAdapter.conversationFiles(store, id))
      rmSync(join(store, name), { force: true });
  }
  /**
   * After the process has stopped, keep this conversation in the chat's folder
   * and drop the participant's older copies. Throwaway conversations, such as
   * a checkpoint summarizer's, are not kept. A failed save leaves no copy of
   * this conversation, so the next connection restores from the saved chat
   * instead of resuming a partial copy.
   */
  private saveConversation(): void {
    const id = this.sessionId,
      store = this.nativeStore,
      home = this.runtime?.home;
    if (!store || !id || !home || !this.keepConversation || !/^[\w-]{1,128}$/.test(id)) return;
    const source = join(home, '.gemini/antigravity-cli/conversations');
    const files = AntigravityAdapter.conversationFiles(source, id);
    if (!files.includes(`${id}.db`)) return;
    try {
      mkdirSync(store, { recursive: true, mode: 0o700 });
      for (const name of files) {
        const temporary = join(store, `${name}.${process.pid}.tmp`);
        copyFileSync(join(source, name), temporary);
        renameSync(temporary, join(store, name));
      }
      // Stale side files would be replayed into the new database, and other
      // conversations are no longer this participant's.
      for (const name of readdirSync(store))
        if (/\.db(-[\w]+)?$/.test(name) && !files.includes(name))
          rmSync(join(store, name), { force: true });
    } catch {
      try {
        this.dropSavedConversation(id);
      } catch {
        // Nothing more to remove; the copy is unusable either way.
      }
    }
  }
}
