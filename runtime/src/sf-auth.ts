// Resolves live-org credentials from the Salesforce CLI (`sf`). Credentials are never CLI flags:
// they come from a CLI login (--target-org) or from SF_INSTANCE_URL + SF_ACCESS_TOKEN.
import { exec, execFile } from 'node:child_process';
import { promisify } from 'node:util';

export type SfCliRunner = (args: string[]) => Promise<{ stdout: string }>;

const MAX_BUFFER = 4 * 1024 * 1024;

/**
 * On Windows the Salesforce CLI is `sf.cmd`, and Node runs a .cmd file only through cmd.exe, which
 * does not take arguments as a list. Each argument is therefore limited to characters cmd.exe gives
 * no meaning to (no & | < > ^ % " or spaces), so the command line cannot be made to run anything else.
 */
const WINDOWS_SAFE_ARG = /^[A-Za-z0-9._@+-]+$/;

export function windowsSfCommandLine(args: string[]): string {
  const unsafe = args.find((a) => !WINDOWS_SAFE_ARG.test(a));
  if (unsafe !== undefined) {
    throw new Error(
      `On Windows, --target-org may only use letters, digits and . _ @ + - ("${unsafe}" does not). Use another alias, or set SF_INSTANCE_URL and SF_ACCESS_TOKEN instead.`,
    );
  }
  return ['sf', ...args].join(' ');
}

const defaultSfCliRunner: SfCliRunner = (args) =>
  process.platform === 'win32'
    ? promisify(exec)(windowsSfCommandLine(args), { maxBuffer: MAX_BUFFER, windowsHide: true })
    : promisify(execFile)('sf', args, { maxBuffer: MAX_BUFFER });

/** Rejects org aliases that could be read as flags or smuggle control characters into `sf`. */
export function assertSafeTargetOrg(raw: string, platform: NodeJS.Platform = process.platform): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('targetOrg must not be empty.');
  }
  if (trimmed.length > 256) {
    throw new Error('targetOrg exceeds maximum allowed length (256 characters).');
  }
  if (trimmed.startsWith('-')) {
    throw new Error('Invalid targetOrg: must not start with "-".');
  }
  if (/[\s\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error('Invalid targetOrg: must not contain whitespace or control characters.');
  }
  if (platform === 'win32') windowsSfCommandLine([trimmed]);
  return trimmed;
}

export interface OrgCredentials {
  instanceUrl: string;
  accessToken: string;
}

export async function sfOrgDisplay(targetOrg: string, runCli: SfCliRunner = defaultSfCliRunner): Promise<OrgCredentials> {
  const safeOrg = assertSafeTargetOrg(targetOrg);
  const run = async (args: string[], label: string): Promise<string> => {
    try {
      const { stdout } = await runCli(args);
      return stdout;
    } catch (err) {
      const e = err as Omit<NodeJS.ErrnoException, 'code'> & { code?: string | number; stderr?: string };
      // cmd.exe reports a missing command with exit code 9009 (and an English or localised message on
      // stderr) rather than with ENOENT. No other platform has exit codes above 255.
      if (e.code === 'ENOENT' || e.code === 9009 || /is not recognized as an internal or external command/i.test(String(e.stderr ?? ''))) {
        throw new Error('The Salesforce CLI (sf) is not installed. Install it and run "sf org login web", or set SF_INSTANCE_URL and SF_ACCESS_TOKEN in the environment.');
      }
      throw new Error(`"sf ${label} --target-org ${safeOrg}" failed. Check that the org alias exists and is logged in.`);
    }
  };

  // The CLI can print warnings around its JSON; a reply that does not parse is reported as such.
  const parse = (out: string, label: string): any => {
    try {
      return JSON.parse(out);
    } catch {
      throw new Error(`"sf ${label} --target-org ${safeOrg} --json" did not return JSON. Run it yourself to see what the Salesforce CLI reports.`);
    }
  };
  const displayOut = await run(['org', 'display', '--target-org', safeOrg, '--json'], 'org display');
  const result = parse(displayOut, 'org display')?.result;
  const instanceUrl: string | undefined = result?.instanceUrl;
  let accessToken: string | undefined = result?.accessToken;

  if (instanceUrl && (!accessToken || /^\[REDACTED\]/i.test(accessToken))) {
    const tokenOut = await run(['org', 'auth', 'show-access-token', '--target-org', safeOrg, '--json'], 'org auth show-access-token');
    const tokenResult = parse(tokenOut, 'org auth show-access-token')?.result;
    accessToken = tokenResult?.accessToken;
  }

  if (!accessToken || !instanceUrl || /^\[REDACTED\]/i.test(accessToken)) {
    throw new Error(`The Salesforce CLI returned no access token for "${safeOrg}". Log in again with "sf org login web".`);
  }
  return { instanceUrl, accessToken };
}
