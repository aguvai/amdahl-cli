// src/context.ts
//
// Per-invocation state: the API base, the selected profile, the credential
// that wins the precedence order, and an API client bound to it. Also the one
// place server and transport failures become CliErrors with exit codes.

import { AmdahlApiError, createAmdahlClient, type AmdahlClient } from './api'
import { amdahlCommand } from './command-name'
import { loadConfig, saveConfig, selectedProfileName, type Config, type Profile } from './config'
import { CliError, EXIT, NETWORK_HINT, exitForHttp, notSignedIn, usageError } from './errors'
import { PromptCancelled, type Io } from './io'
import { refreshTokens } from './oauth'
import type { Output } from './output'
import { createSecretStore, keychainAccount, type SecretStore } from './secrets'

/** The production API host. */
export const DEFAULT_API_URL = 'https://app.amdahl.ai'

/** Where the winning credential came from (reported by `whoami`). */
export type CredentialSource =
  | 'flag'
  | 'env:AMDAHL_KEY'
  | 'env:AMDAHL_API_KEY'
  | 'env:AMDAHL_ACCESS_TOKEN'
  | 'profile'

/** A credential ready to send. */
export interface Credential {
  source: CredentialSource
  token: string
  /** The profile name, only for `profile`. */
  profile?: string
}

/** Everything a command needs. */
export interface Ctx {
  io: Io
  out: Output
  flags: Record<string, string | boolean | undefined>
  config: Config
  /** The selected profile's name, whether or not it exists. */
  profileName: string | null
  /** The selected profile, when it exists. */
  profile: Profile | null
  apiUrl: string
  /** True when prompts are not allowed. */
  nonInteractive: boolean
  /** The old name the command was typed as (`optimize`), when it was. */
  oldName?: string
  secrets: () => SecretStore
  saveConfig: () => void
}

/** Validate and normalise an API base URL (no trailing slash). */
export function normaliseApiUrl(raw: string): string {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw usageError(`Not a valid API URL: ${raw}`)
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw usageError(`The API URL must be http or https: ${raw}`)
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`
}

/** Build the context from parsed flags. */
export function createCtx(io: Io, out: Output, flags: Ctx['flags']): Ctx {
  const config = loadConfig(io)
  const profileName = selectedProfileName(io, config, str(flags.profile))
  const profile = profileName ? (config.profiles[profileName] ?? null) : null
  const rawApi = str(flags['api-url']) || io.env.AMDAHL_API_URL || profile?.api_url || DEFAULT_API_URL
  let store: SecretStore | null = null
  return {
    io,
    out,
    flags,
    config,
    profileName,
    profile,
    apiUrl: normaliseApiUrl(rawApi),
    nonInteractive: !io.stdinIsTTY || io.env.AMDAHL_NO_PROMPT === '1',
    secrets: () => (store ??= createSecretStore(io, { verbose: flags.verbose === true })),
    saveConfig: () => saveConfig(io, config),
  }
}

/** A string flag value, or undefined. */
export function str(value: string | boolean | undefined): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/**
 * The credential that wins: `--api-key`, AMDAHL_KEY, AMDAHL_API_KEY,
 * AMDAHL_ACCESS_TOKEN, then the stored OAuth profile (refreshed when it has
 * under 60 s left).
 *
 * @throws exit 3 with the not-signed-in message when there is none.
 */
export async function resolveCredential(ctx: Ctx): Promise<Credential> {
  const flag = str(ctx.flags['api-key'])
  if (flag) return { source: 'flag', token: flag }
  const env = ctx.io.env
  if (env.AMDAHL_KEY) return { source: 'env:AMDAHL_KEY', token: env.AMDAHL_KEY }
  if (env.AMDAHL_API_KEY) return { source: 'env:AMDAHL_API_KEY', token: env.AMDAHL_API_KEY }
  if (env.AMDAHL_ACCESS_TOKEN) {
    return { source: 'env:AMDAHL_ACCESS_TOKEN', token: env.AMDAHL_ACCESS_TOKEN }
  }
  return profileCredential(ctx)
}

/**
 * The stored OAuth credential, required. For commands that need a console
 * user behind them (`keys create|revoke`, `auth token`): any higher-precedence
 * source exits 4 `oauth_required`.
 */
export async function requireOAuthCredential(ctx: Ctx): Promise<Credential> {
  const winner = str(ctx.flags['api-key'])
    ? 'flag'
    : ['AMDAHL_KEY', 'AMDAHL_API_KEY', 'AMDAHL_ACCESS_TOKEN'].find((k) => ctx.io.env[k])
  if (winner) {
    throw new CliError(
      'oauth_required',
      `This command needs your own sign-in, but a credential from ${winner === 'flag' ? '--api-key' : winner} takes precedence.`,
      EXIT.forbidden,
      `Unset it and run \`${amdahlCommand('login')}\`.`
    )
  }
  return profileCredential(ctx)
}

async function profileCredential(ctx: Ctx): Promise<Credential> {
  const { profile, profileName } = ctx
  if (!profile || !profileName) {
    throw new CliError('not_signed_in', notSignedIn(), EXIT.unauthenticated)
  }
  // A profile's token only ever goes to the host that issued it, so an
  // --api-url / AMDAHL_API_URL pointing elsewhere cannot leak it.
  if (normaliseApiUrl(profile.api_url) !== ctx.apiUrl) {
    throw new CliError(
      'profile_host_mismatch',
      `Profile "${profileName}" is signed in to ${profile.api_url}, not ${ctx.apiUrl}.`,
      EXIT.usage,
      `Drop --api-url / AMDAHL_API_URL, or run \`${amdahlCommand('login')}\` against that host.`
    )
  }
  const account = keychainAccount(profile.api_url, profileName)
  const store = ctx.secrets()
  const secrets = await store.get(account)
  if (!secrets) throw new CliError('not_signed_in', notSignedIn(), EXIT.unauthenticated)

  const left = Date.parse(secrets.access_expires_at) - ctx.io.now()
  if (Number.isFinite(left) && left >= 60_000) {
    return { source: 'profile', token: secrets.access_token, profile: profileName }
  }
  const refreshed = await refreshTokens(ctx.io, profile.api_url, secrets.refresh_token)
  if (refreshed === 'invalid_grant') {
    await store.delete(account)
    throw new CliError(
      'invalid_grant',
      'Your sign-in has expired.',
      EXIT.unauthenticated,
      `Run \`${amdahlCommand('login')}\` again.`
    )
  }
  await store.set(account, refreshed)
  return { source: 'profile', token: refreshed.access_token, profile: profileName }
}

/** An API client that sends the credential as `Authorization: Bearer`. */
export function apiClient(ctx: Ctx, credential: Credential): AmdahlClient {
  return createAmdahlClient({ baseUrl: ctx.apiUrl, token: credential.token, source: credential.source })
}

/** Pull `details` from a server error body, when it sent any. */
export function errorDetails(body: string | undefined): Record<string, unknown> {
  if (!body) return {}
  try {
    const parsed = JSON.parse(body) as { error?: { details?: unknown }; details?: unknown }
    const details = (typeof parsed.error === 'object' && parsed.error?.details) || parsed.details
    return details && typeof details === 'object' ? (details as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

/** What each call does, said as a verb, for "This credential cannot <verb>." Longest path first. */
const CALL_VERBS: [string, string][] = [
  ['/campaigns', 'add leads to a sequencer campaign'],
  ['/pushes/', 'add leads to a sequencer campaign'],
  ['/messages/outbound/batch', 'write a list of messages'],
  ['/messages/outbound_prompt', 'grade or improve a prompt'],
  ['/feedback', 'record feedback'],
  ['/messages/outbound/runs/', 'read a run'],
  ['/search/overview', 'read what the workspace holds'],
  ['/search/fields', 'read what the workspace holds'],
  ['/messages/outbound', 'write messages'],
  ['/messages/report_send', 'report sends'],
  ['/research/', 'read research'],
  ['/search/query', 'search'],
  ['/connections', 'read connections'],
  ['/setup/status', 'read the setup status'],
]

/**
 * The scopes a refusal names: the server's `error.details.missing_scopes`, or
 * the one `error.details.required_scope` of a `scope_not_granted` refusal, else
 * the list in its `Missing required scope(s): a, b` message (servers before the
 * field). Empty when none says.
 */
function missingScopes(err: AmdahlApiError): string[] {
  const details = errorDetails(err.responseBody)
  const listed = details.missing_scopes
  if (Array.isArray(listed)) return listed.filter((s): s is string => typeof s === 'string' && s.length > 0)
  if (typeof details.required_scope === 'string' && details.required_scope.length > 0) return [details.required_scope]
  const match = /^Missing required scope\(s\):\s*(.+?)\.?$/i.exec(err.message)
  return match ? match[1]!.split(/,\s*/).map((s) => s.trim()).filter(Boolean) : []
}

/** Scopes only a Customer agent key (`--preset agent`) carries among the presets a member can pick. */
const AGENT_ONLY_SCOPES = new Set([
  'conversations:write',
  'external_search:execute',
  'config:write',
  'context:write',
  'context:query',
  'data:write',
  'evals:execute',
  'evals:write',
  'notifications:write',
  'versioning:write',
])

/**
 * The sentence for a credential that lacks a scope: which permission is
 * missing, what it stops, and how to get a key that has it. A key made with no
 * `--preset` can write messages and search; research and workspace changes need
 * `--preset agent`. No preset carries `sequencers:push` and `keys create`
 * cannot add it, so for that scope the sentence names the console's Create key
 * option instead (a sign-in from this version asks for it).
 */
export function missingScopeMessage(verb: string, scopes: readonly string[]): string {
  const agent = scopes.some((s) => AGENT_ONLY_SCOPES.has(s))
  const make = amdahlCommand(`keys create --name ci${agent ? ' --preset agent' : ''}`)
  const login = amdahlCommand('login')
  if (scopes.length === 0) {
    return `This credential cannot ${verb}. Make a key that can: \`${make}\`, or run \`${login}\` again.`
  }
  const which = `the ${scopes.join(' and ')} permission${scopes.length > 1 ? 's' : ''}`
  if (scopes.includes('sequencers:push')) {
    const preset = agent ? 'the Customer agent preset and ' : ''
    return `This credential is missing ${which}, so it cannot ${verb}. Run \`${login}\` again, or use a key created in the console with ${preset}Add leads to sequencer campaigns turned on.`
  }
  return `This credential is missing ${which}, so it cannot ${verb}. Make a key that has it: \`${make}\`, or run \`${login}\` again.`
}

/**
 * The sentence a person reads for a refusal of the credential, or null when
 * the server's own message is the one to show. Only this sentence changes: the
 * error's `code` (the server's) and its `hint` stay what they were, because
 * agents branch on them. A key or token the server will not take says so, a
 * sign-in it will not take says so, and a missing scope says what this
 * credential cannot do, the permission it lacks and the command that makes a key
 * that has it, never the server's bare `Missing required scope(s)`.
 */
function plainMessage(err: AmdahlApiError): string | null {
  if (err.statusCode === 401 && err.credentialSource) {
    if (err.credentialSource === 'profile') return 'Your sign-in is no longer valid.'
    // AMDAHL_ACCESS_TOKEN is an OAuth access token; the other sources are API keys.
    const noun = err.credentialSource === 'env:AMDAHL_ACCESS_TOKEN' ? 'token' : 'key'
    return `This ${noun} isn't valid (revoked or expired).`
  }
  // `scope_not_granted`: a key whose grant does not name a scope that must be named, such as
  // sequencers:push on a Full admin or older key (amdahl-app `sequencerPush/callerRules.ts`).
  if (err.errorCode === 'missing_scope' || err.errorCode === 'scope_not_granted' || /^Missing required scope/i.test(err.message)) {
    const verb = CALL_VERBS.find(([prefix]) => err.path.includes(prefix))?.[1] ?? 'do this'
    return missingScopeMessage(verb, missingScopes(err))
  }
  return null
}

/**
 * Turn anything a request threw into a CliError. AmdahlApiError carries the
 * HTTP status and the server's code; anything else is a transport failure.
 */
export function toCliError(err: unknown): CliError {
  if (err instanceof CliError) return err
  if (err instanceof PromptCancelled) return new CliError('cancelled', 'Stopped. Nothing changed.', EXIT.cancelled)
  if (err instanceof AmdahlApiError) {
    const exit = exitForHttp(err.statusCode, err.errorCode)
    const details = errorDetails(err.responseBody)
    const retry = typeof details.retry_after_seconds === 'number' ? details.retry_after_seconds : err.retryAfterSeconds
    const hint =
      exit === EXIT.unauthenticated
        ? `Run \`${amdahlCommand('login')}\`, or check AMDAHL_KEY.`
        : typeof retry === 'number'
          ? `Try again in ${retry} seconds.`
          : undefined
    const refused = new CliError(err.errorCode ?? `http_${err.statusCode}`, plainMessage(err) ?? err.message, exit, hint)
    if (typeof retry === 'number') refused.retryAfterSeconds = retry
    return refused
  }
  const message = err instanceof Error ? err.message : String(err)
  if (droppedMidRequest(err)) {
    return new CliError(
      'network_error',
      'The connection dropped while Amdahl was working, before its answer came back.',
      EXIT.network,
      'Run the same command again. An Outbound run that finished on Amdahl\'s side comes back at no cost.',
      message
    )
  }
  return new CliError('network_error', `Could not reach the Amdahl API: ${message}`, EXIT.network, NETWORK_HINT)
}

/** Errors that mean the request never left this computer: no address, refused, no route, connect timeout. */
const NEVER_CONNECTED = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT', 'ENETDOWN'])

/**
 * True when fetch failed after the connection was made: the socket closed or reset, or the answer
 * timed out. The request was sent, so the server may have run it ("Could not reach" would be wrong).
 */
function droppedMidRequest(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  const cause = (err as { cause?: unknown }).cause
  const code = cause && typeof cause === 'object' ? String((cause as { code?: unknown }).code ?? '') : ''
  if (!code || NEVER_CONNECTED.has(code)) return false
  return /^(ECONNRESET|EPIPE|ETIMEDOUT|UND_ERR_SOCKET|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|UND_ERR_CLOSED)$/.test(code)
}

/** Run a request and rethrow any failure as a CliError. */
export async function call<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    throw toCliError(err)
  }
}
