import { fileURLToPath } from 'node:url';
import { appendFileSync } from 'node:fs';
import { toolInputs } from './tools.js';

/**
 * Byte-free record of one hook invocation: a bounded tool name, the decision
 * and whether the call meets the startup probe's argument contract. Arguments
 * themselves are never recorded.
 */
export interface HookObservation {
  tool: string;
  decision: 'allow' | 'deny';
  probeCall?: boolean;
}
/**
 * The probe call contract, closed. The startup probe asks the selected profile
 * for one native `list_resources` call on the room server. MCP inheritance
 * exposes that native wrapper to the profile, the hook always denies it, and
 * it reads nothing even if a denial were ignored. A call meets the contract
 * only when its arguments are a plain object whose sole key is `ServerName`,
 * equal to the room server. Any other shape yields no enforcement evidence.
 */
export const probeServer = 'chittr';
export function probeCallMatches(args: unknown): boolean {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return false;
  const keys = Object.keys(args);
  return (
    keys.length === 1 &&
    keys[0] === 'ServerName' &&
    (args as { ServerName?: unknown }).ServerName === probeServer
  );
}
export function hookObservation(payload: any, decision: object): HookObservation {
  const name = payload?.toolCall?.name;
  return {
    tool: typeof name === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(name) ? name : 'unrecognized',
    decision: (decision as { decision?: string }).decision === 'allow' ? 'allow' : 'deny',
    probeCall: probeCallMatches(payload?.toolCall?.args),
  };
}

export function antigravityPermission(payload: any): object {
  const call = payload?.toolCall;
  const args = call?.args;
  if (call?.name === 'finish') return { decision: 'allow' };
  if (
    call?.name === 'call_mcp_tool' &&
    args?.ServerName === 'chittr' &&
    typeof args.ToolName === 'string' &&
    Object.hasOwn(toolInputs, args.ToolName)
  )
    return { decision: 'allow', permissionOverrides: [`mcp(chittr/${args.ToolName})`] };
  return {
    decision: 'deny',
    reason:
      'Use the room MCP tools. Missing permissions require a YAML config change and idle reload.',
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // The adapter names an observation file inside the isolated runtime. Every
  // invocation appends its bounded record there, which is how the adapter can
  // tell that the live selected profile routed a tool call through this hook.
  // Recording never changes the decision, and a recording failure denies.
  const observations = process.argv[2];
  const answer = (payload: unknown) => {
    let decision = antigravityPermission(payload);
    if (observations)
      try {
        appendFileSync(observations, JSON.stringify(hookObservation(payload, decision)) + '\n', {
          mode: 0o600,
        });
      } catch {
        decision = { decision: 'deny', reason: 'Room policy observation could not be recorded.' };
      }
    process.stdout.write(JSON.stringify(decision) + '\n');
  };
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    input += chunk;
    if (input.length > 2 * 1024 * 1024) {
      answer(null);
      process.exit(0);
    }
  });
  process.stdin.on('end', () => {
    let payload: unknown;
    try {
      payload = JSON.parse(input);
    } catch {
      /* Deny malformed input. */
    }
    answer(payload);
  });
}
