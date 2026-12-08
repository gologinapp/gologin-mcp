import { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';

const ANDROID_OS = 'android-cloud';
const POLL_INTERVAL_MS = 3000;
const DEFAULT_WAIT_SECONDS = 300;
const MAX_WAIT_SECONDS = 300;

const SESSION_NOTE =
  'Free and trial plans get a fixed 5-minute session that cannot be extended. ' +
  'Paid sessions stop after 15 minutes without keep-alive and last at most 60 minutes.';

export type AndroidContext = {
  signal?: AbortSignal;
  progressToken?: string | number;
  sendNotification?: (notification: any) => Promise<void>;
};

type ApiResponse = {
  ok: boolean;
  status: number;
  body: any;
};

class AndroidApiError extends Error {
  constructor(public status: number, public body: any) {
    super(extractMessage(body) || `HTTP ${status}`);
  }
}

function extractMessage(body: any): string {
  if (!body) return '';
  if (typeof body === 'string') return body;
  const message = body.message ?? body.error ?? body.statusMessage;
  if (Array.isArray(message)) return message.join('; ');
  return typeof message === 'string' ? message : JSON.stringify(body);
}

const ERROR_HINTS: Array<[RegExp, string]> = [
  [/Upgrade your plan/i, 'The current plan does not include Cloud Android. Upgrade the plan to run Android profiles in the cloud.'],
  [/launch limit reached/i, 'The Cloud Android launch limit is reached. List running phones with android_get_session (without profileId), stop one with android_stop_profile, then retry.'],
  [/runByAnotherUser/i, 'This profile is already running for another user.'],
  [/cannot run/i, 'This account has no permission to run this profile.'],
  [/has been deleted|have been already deleted/i, 'The profile has already been deleted.'],
  [/not a member/i, 'This account is not a member of these profiles.'],
  [/cannot manage this folder/i, 'This account cannot manage profiles in that folder.'],
];

function hintFor(message: string): string | undefined {
  return ERROR_HINTS.find(([re]) => re.test(message))?.[1];
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('Cancelled'));
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Cancelled'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

function ok(data: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}

function fail(error: unknown): CallToolResult {
  if (error instanceof AndroidApiError) {
    const hint = hintFor(error.message);
    return {
      isError: true,
      content: [{
        type: 'text',
        text: JSON.stringify({ error: error.message, httpStatus: error.status, ...(hint ? { hint } : {}) }, null, 2),
      }],
    };
  }
  return {
    isError: true,
    content: [{ type: 'text', text: `Error: ${error instanceof Error ? error.message : String(error)}` }],
  };
}

function requireString(args: Record<string, any>, key: string): string {
  const value = args[key];
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`"${key}" is required`);
  }
  return value.trim();
}

function optionalString(args: Record<string, any>, key: string): string | undefined {
  const value = args[key];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export class AndroidTools {
  constructor(private getBaseUrl: () => string, private token?: string) {}

  static readonly names = new Set([
    'android_create_profile',
    'android_list_profiles',
    'android_start_profile',
    'android_get_session',
    'android_keep_alive',
    'android_stop_profile',
    'android_get_launch_limit',
  ]);

  has(name: string): boolean {
    return AndroidTools.names.has(name);
  }

  listTools(): Tool[] {
    const profileId = { type: 'string', description: 'Cloud Android profile ID.' };
    const workspaceId = { type: 'string', description: 'Workspace ID from get_workspaces.' };

    return [
      {
        name: 'android_create_profile',
        description:
          'Create a Cloud Android profile (a phone that runs in the GoLogin cloud). ' +
          'Fails with 403 when the plan profile limit is reached.',
        inputSchema: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Profile name.' },
            folderName: { type: 'string', description: 'Optional folder to put the profile in.' },
            workspaceId: { ...workspaceId, description: 'Workspace ID from get_workspaces. Defaults to the account default workspace.' },
          },
          required: ['name'],
        },
      },
      {
        name: 'android_list_profiles',
        description:
          'List Cloud Android profiles of a workspace. Regular profile lists do not include Android profiles. ' +
          'Get the workspace ID with get_workspaces.',
        inputSchema: {
          type: 'object',
          properties: {
            workspaceId,
            search: { type: 'string', description: 'Filter by profile name.' },
            page: { type: 'number', description: 'Page number, starting at 1.', minimum: 1 },
          },
          required: ['workspaceId'],
        },
      },
      {
        name: 'android_start_profile',
        description:
          'Start a Cloud Android phone and wait until its connection URL (remoteOrbitaUrl) is ready. ' +
          'The phone can take up to about 200 seconds to boot. If it is not ready within waitSeconds, ' +
          'the result is "pending": call android_get_session later. ' +
          'Check how many phones can run at once with android_get_launch_limit. ' + SESSION_NOTE,
        inputSchema: {
          type: 'object',
          properties: {
            profileId,
            workspaceId: { ...workspaceId, description: 'Workspace ID from get_workspaces. Defaults to the account default workspace.' },
            waitSeconds: {
              type: 'number',
              description: `How long to wait for the URL, 0-${MAX_WAIT_SECONDS} seconds. Default ${DEFAULT_WAIT_SECONDS}. Use 0 to return immediately.`,
              minimum: 0,
              maximum: MAX_WAIT_SECONDS,
            },
          },
          required: ['profileId'],
        },
      },
      {
        name: 'android_get_session',
        description:
          'Get the cloud session of an Android profile: "running" with its URL, "pending" while the phone boots, ' +
          'or "not_running". Without profileId, lists all running cloud profiles.',
        inputSchema: {
          type: 'object',
          properties: { profileId: { ...profileId, description: 'Cloud Android profile ID. Omit to list all running cloud profiles.' } },
        },
      },
      {
        name: 'android_keep_alive',
        description:
          'Extend running Cloud Android sessions. Call it at least every 15 minutes while the user still needs the phone. ' +
          SESSION_NOTE,
        inputSchema: {
          type: 'object',
          properties: {
            profileIds: { type: 'array', items: { type: 'string' }, minItems: 1, description: 'IDs of running Android profiles.' },
          },
          required: ['profileIds'],
        },
      },
      {
        name: 'android_stop_profile',
        description: 'Stop a running Cloud Android phone. To delete the profile use delete_profile; a running phone is stopped automatically.',
        inputSchema: {
          type: 'object',
          properties: { profileId },
          required: ['profileId'],
        },
      },
      {
        name: 'android_get_launch_limit',
        description: 'Get how many Cloud Android profiles can run at the same time.',
        inputSchema: {
          type: 'object',
          properties: { profileId },
          required: ['profileId'],
        },
      },
    ];
  }

  async call(name: string, args: Record<string, any> = {}, ctx: AndroidContext = {}): Promise<CallToolResult> {
    try {
      switch (name) {
        case 'android_create_profile':
          return ok(await this.createProfile(args));
        case 'android_list_profiles':
          return ok(await this.listProfiles(args));
        case 'android_start_profile':
          return await this.startProfile(args, ctx);
        case 'android_get_session':
          return ok(await this.getSession(optionalString(args, 'profileId')));
        case 'android_keep_alive':
          return ok(await this.keepAlive(args));
        case 'android_stop_profile':
          return ok(await this.stopProfile(requireString(args, 'profileId')));
        case 'android_get_launch_limit': {
          const id = requireString(args, 'profileId');
          const res = await this.request('GET', `/browser/web/${encodeURIComponent(id)}/cloud-android/limit`);
          return ok({ maxRunningAndroidProfiles: res.body });
        }
        default:
          throw new Error(`Tool "${name}" not found`);
      }
    } catch (error) {
      return fail(error);
    }
  }

  private async createProfile(args: Record<string, any>) {
    const body: Record<string, string> = { name: requireString(args, 'name'), os: ANDROID_OS };
    const folderName = optionalString(args, 'folderName');
    if (folderName) body.folderName = folderName;
    const workspaceId = optionalString(args, 'workspaceId');
    const query = workspaceId ? { currentWorkspace: workspaceId } : undefined;
    const res = await this.request('POST', '/browser/quick', { body, query });
    const p = res.body ?? {};
    return { id: p.id, name: p.name, os: p.os, canBeRunning: p.canBeRunning, isRunning: p.isRunning };
  }

  private async listProfiles(args: Record<string, any>) {
    const wid = requireString(args, 'workspaceId');
    const query: Record<string, string> = { isAndroidCloud: 'true' };
    const search = optionalString(args, 'search');
    if (search) query.search = search;
    if (args.page !== undefined) query.page = String(args.page);
    const res = await this.request('GET', `/workspaces/${encodeURIComponent(wid)}/profiles`, { query });
    const profiles = (res.body?.profiles ?? []).map((p: any) => ({
      id: p.id,
      name: p.name,
      os: p.os,
      status: p.status,
      canBeRunning: p.canBeRunning,
      isRunDisabled: p.isRunDisabled,
      ...(p.runDisabledReason ? { runDisabledReason: p.runDisabledReason } : {}),
      createdAt: p.createdAt,
    }));
    return { total: res.body?.total, profiles };
  }

  private async startProfile(args: Record<string, any>, ctx: AndroidContext): Promise<CallToolResult> {
    const id = requireString(args, 'profileId');
    const workspaceId = optionalString(args, 'workspaceId');
    const rawWait = args.waitSeconds === undefined ? DEFAULT_WAIT_SECONDS : Number(args.waitSeconds);
    const waitSeconds = Number.isFinite(rawWait) ? Math.min(Math.max(rawWait, 0), MAX_WAIT_SECONDS) : DEFAULT_WAIT_SECONDS;

    const res = await this.request('POST', `/browser/${encodeURIComponent(id)}/web`, {
      body: workspaceId ? { workspaceId } : {},
    });
    const status: string = res.body?.status ?? '';

    if (status.endsWith('error')) {
      const message = res.body?.statusMessage || 'The phone failed to start';
      const hint = hintFor(message);
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ profileId: id, status: 'error', error: message, ...(hint ? { hint } : {}) }, null, 2) }],
      };
    }
    if (res.body?.remoteOrbitaUrl) {
      return ok({ profileId: id, status: 'running', url: res.body.remoteOrbitaUrl });
    }

    const startedAt = Date.now();
    const deadline = startedAt + waitSeconds * 1000;
    while (Date.now() < deadline) {
      await sleep(Math.min(POLL_INTERVAL_MS, Math.max(deadline - Date.now(), 0)), ctx.signal);
      const session = await this.getSession(id);
      if (session.status === 'running') return ok(session);
      await this.reportProgress(ctx, Math.round((Date.now() - startedAt) / 1000), waitSeconds,
        `Waiting for the phone to boot (${Math.round((Date.now() - startedAt) / 1000)}s)`);
    }

    const session = await this.getSession(id);
    if (session.status === 'running') return ok(session);
    return ok({
      profileId: id,
      status: 'pending',
      message: `The phone is still booting after ${waitSeconds}s. Call android_get_session with this profileId to get the URL.`,
    });
  }

  private async getSession(profileId?: string): Promise<any> {
    const res = await this.request('GET', '/browser/web/active-browsers');
    const running: any[] = res.body?.profiles ?? [];
    if (!profileId) {
      return {
        profiles: running.map(p => ({
          profileId: p.id,
          type: p.type,
          status: p.remoteOrbitaUrl ? 'running' : 'pending',
          ...(p.remoteOrbitaUrl ? { url: p.remoteOrbitaUrl } : {}),
        })),
      };
    }
    const entry = running.find(p => p.id === profileId);
    if (!entry) return { profileId, status: 'not_running' };
    if (!entry.remoteOrbitaUrl) return { profileId, status: 'pending' };
    return { profileId, status: 'running', url: entry.remoteOrbitaUrl };
  }

  private async keepAlive(args: Record<string, any>) {
    const ids = Array.isArray(args.profileIds)
      ? args.profileIds.filter((v: unknown) => typeof v === 'string' && v.trim()).map((v: string) => v.trim())
      : [];
    if (ids.length === 0) throw new Error('"profileIds" must be a non-empty array of profile IDs');
    const res = await this.request('PATCH', '/browser/run-sync', {
      body: {
        type: 'web',
        profiles: ids.map((id: string) => ({ id, isRunning: true, isAndroidClientActive: true })),
      },
    });
    const sessions = (res.body?.profilesRunningInWeb ?? []).map((p: any) => ({
      profileId: p.id,
      type: p.type,
      status: p.status,
      ...(p.remoteOrbitaUrl ? { url: p.remoteOrbitaUrl } : {}),
    }));
    return {
      status: 'ok',
      profileIds: ids,
      ...(sessions.length ? { sessions } : {}),
      message: 'Keep-alive sent. Call android_get_session to check that a phone is still running.',
    };
  }

  private async stopProfile(id: string) {
    try {
      await this.request('DELETE', `/browser/${encodeURIComponent(id)}/web`);
      return { profileId: id, status: 'stopped' };
    } catch (error) {
      // The API answers 500 when the phone is not running anymore.
      if (error instanceof AndroidApiError && error.status === 500) {
        return { profileId: id, status: 'not_running', message: 'The phone was already stopped.' };
      }
      throw error;
    }
  }

  private async reportProgress(ctx: AndroidContext, progress: number, total: number, message: string) {
    if (ctx.progressToken === undefined || !ctx.sendNotification) return;
    try {
      await ctx.sendNotification({
        method: 'notifications/progress',
        params: { progressToken: ctx.progressToken, progress, total, message },
      });
    } catch {
      // Progress is best effort.
    }
  }

  private async request(
    method: string,
    path: string,
    opts: { query?: Record<string, string> | undefined; body?: unknown } = {}
  ): Promise<ApiResponse> {
    let url = `${this.getBaseUrl()}${path}`;
    if (opts.query && Object.keys(opts.query).length > 0) {
      url += `?${new URLSearchParams(opts.query).toString()}`;
    }
    const headers: Record<string, string> = { 'User-Agent': 'gologin-mcp' };
    if (this.token) headers['Authorization'] = `Bearer ${this.token}`;
    const init: RequestInit = { method, headers };
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }

    const response = await fetch(url, init);
    const text = await response.text();
    let body: any = text;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        // keep text
      }
    } else {
      body = null;
    }

    if (!response.ok) throw new AndroidApiError(response.status, body);
    return { ok: true, status: response.status, body };
  }
}
