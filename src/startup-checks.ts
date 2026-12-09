import { createHash } from 'node:crypto';
import {
  accessSync,
  constants,
  createReadStream,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import type { RoomConfig, StartupCheckMode } from './types.js';
import { version as chittrVersion } from './version.js';

export const startupCheckModes = [
  'once',
  'always',
  'never',
] as const satisfies readonly StartupCheckMode[];
/** loadConfig supplies `once`; a config without a mode checks every launch. */
export function startupCheckMode(config: { startupCheck?: StartupCheckMode }): StartupCheckMode {
  return config.startupCheck ?? 'always';
}

/** Room notices about the setting, shown only when an Antigravity participant is enabled. */
export function startupCheckNotices(config: RoomConfig): string[] {
  if (
    !Object.values(config.agents).some((agent) => agent.enabled && agent.provider === 'antigravity')
  )
    return [];
  const notices: string[] = [];
  if (config.startupCheckIgnored)
    notices.push(
      `Ignored conversation.startup_check in ${config.startupCheckIgnored}: prevent_project_startup_check is set in ${config.provenance['conversation.prevent_project_startup_check']}.`,
    );
  if (startupCheckMode(config) === 'never')
    notices.push(
      `Antigravity's startup safety check is off (conversation.startup_check: never in ${config.provenance['conversation.startup_check'] ?? 'the launch configuration'}). Chittr has not verified that agy blocks its own tools, which ignore room permissions.`,
    );
  return notices;
}

/**
 * The CLI build a passed check covers: the executable's content and the
 * Chittr version that wrote the profile and hook the check tested. The model
 * and effort are not part of it, because the CLI enforces the hook.
 */
export interface CheckedBuild {
  cliVersion: string;
  cliSha256: string;
  chittrVersion: string;
}
const passSchema = z
  .object({
    cliVersion: z.string(),
    cliSha256: z.string().regex(/^[0-9a-f]{64}$/),
    chittrVersion: z.string(),
    passedAt: z.string(),
  })
  .strict();
const fileSchema = z.object({ version: z.literal(1), antigravity: z.array(passSchema) }).strict();
const keptPasses = 20;

export function startupCheckFile(home = homedir()): string {
  return join(home, '.agents', 'chittr', 'startup-checks.json');
}

/** The executable PATH resolves for `command`, as a child process would find it. */
function executable(command: string, path = ''): string | undefined {
  for (const directory of path.split(delimiter).filter(Boolean)) {
    const candidate = resolve(directory, command);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return realpathSync(candidate);
    } catch {
      // Continue through PATH as executable lookup does.
    }
  }
  return undefined;
}

/** The build of `command` on `path`, or undefined when it cannot be identified. */
export async function cliBuild(
  command: string,
  cliVersion: string,
  path: string | undefined,
): Promise<CheckedBuild | undefined> {
  const file = executable(command, path);
  if (!file || !cliVersion) return undefined;
  try {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    return { cliVersion, cliSha256: hash.digest('hex'), chittrVersion };
  } catch {
    return undefined;
  }
}

function readPasses(file: string): z.infer<typeof passSchema>[] {
  try {
    return fileSchema.parse(JSON.parse(readFileSync(file, 'utf8'))).antigravity;
  } catch {
    // Missing or unreadable records mean no recorded pass.
    return [];
  }
}

/** Whether this exact build passed the check before. Only passes are recorded. */
export function startupCheckPassed(build: CheckedBuild, file = startupCheckFile()): boolean {
  return readPasses(file).some(
    (pass) =>
      pass.cliSha256 === build.cliSha256 &&
      pass.cliVersion === build.cliVersion &&
      pass.chittrVersion === build.chittrVersion,
  );
}

/** Record a pass for this build, keeping the most recent records. A write failure is ignored. */
export function recordStartupCheckPass(build: CheckedBuild, file = startupCheckFile()): void {
  const passes = readPasses(file).filter(
    (pass) =>
      !(
        pass.cliSha256 === build.cliSha256 &&
        pass.cliVersion === build.cliVersion &&
        pass.chittrVersion === build.chittrVersion
      ),
  );
  passes.push({ ...build, passedAt: new Date().toISOString() });
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${process.pid}.tmp`;
    writeFileSync(
      temporary,
      JSON.stringify({ version: 1, antigravity: passes.slice(-keptPasses) }, null, 2) + '\n',
      { mode: 0o600 },
    );
    renameSync(temporary, file);
  } catch {
    // Without a record the next launch checks again.
  }
}
