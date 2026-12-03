// `amdahl outbound`, and `amdahl optimize`, its old name: the same command, the same
// requests, stdout and exit code, with one more line on stderr that names the new
// command. All against the mock server.

import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { COMMAND_OPTIONS, parseCommandLine } from '../src/args'
import { cli, fakeIo, type FakeIo } from './helpers/fake-io'
import { API_KEY, KNOWN_RUN, startMockServer, type MockServer } from './helpers/mock-server'

let server: MockServer | null = null
afterEach(async () => {
  await server?.close()
  server = null
})

const NOTICE = '`optimize` is now `amdahl outbound`. The old name still works.\n'

type Options = Parameters<typeof startMockServer>[0]

async function withKey(options: Options = {}, env: Record<string, string> = {}): Promise<FakeIo> {
  server = await startMockServer(options)
  return fakeIo({ AMDAHL_API_URL: server.url, AMDAHL_KEY: API_KEY, ...env })
}

function write(io: FakeIo, name: string, text: string): string {
  const path = join(io.cwd, name)
  writeFileSync(path, text)
  return path
}

const sent = () => server!.log.map((l) => ({ method: l.method, path: l.path, body: l.body }))

/** What changes from one run to the next and is no part of the comparison: the temp folder, and a new batch's id and times. */
function steady(io: FakeIo, text: string): string {
  return text
    .split(io.homedir)
    .join('HOME')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, 'UUID')
    .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, 'TIME')
}

/** Run `amdahl <name> ...` on a fresh server and home, and keep what a script would see. */
async function under(name: 'outbound' | 'optimize', args: (io: FakeIo) => string[], options: Options = {}, env: Record<string, string> = {}) {
  await server?.close()
  const io = await withKey(options, env)
  const r = await cli(io, name, ...args(io))
  return { code: r.code, stdout: steady(io, r.stdout), stderr: steady(io, r.stderr), requests: sent().map((q) => ({ ...q, path: steady(io, q.path), body: steady(io, q.body) })), io }
}

describe('amdahl outbound', () => {
  it('writes a message: the message on stdout, the run on stderr, and no line about an old name', async () => {
    const io = await withKey()
    const r = await cli(io, 'outbound', write(io, 'draft.md', 'Hi Dana'), '--channel', 'email')
    expect(r.code).toBe(0)
    expect(r.stdout).toBe('better: Hi Dana\n')
    expect(r.stderr).toContain('Run: r1\n')
    expect(r.stderr).not.toContain('optimize')
    expect(sent()).toContainEqual({ method: 'POST', path: '/api/platform/v1/messages/outbound', body: JSON.stringify({ message: 'Hi Dana', channel: 'email' }) })
  })

  it('takes the flags amdahl optimize took', () => {
    expect(Object.keys(COMMAND_OPTIONS.outbound ?? {}).sort()).toEqual(['batch', 'channel', 'context', 'evidence', 'for', 'force', 'list', 'no-wait', 'on-unsupported', 'tries'])
    expect(parseCommandLine(['outbound', 'a.md', '--tries'])).toEqual({ command: 'outbound', args: ['a.md'], flags: { tries: true } })
    expect(parseCommandLine(['optimize', 'a.md', '--tries'])).toEqual({ command: 'outbound', args: ['a.md'], flags: { tries: true }, oldName: 'optimize' })
  })
})

describe('amdahl optimize, the old name', () => {
  const draft = (io: FakeIo) => write(io, 'draft.md', 'Hi Dana')
  const list = (io: FakeIo) => write(io, 'drafts.csv', 'message\nHi Dana\nHi Sam\n')

  it.each<[string, (io: FakeIo) => string[], Options?]>([
    ['one file', (io) => [draft(io)]],
    ['two files', (io) => [draft(io), write(io, 'b.md', 'Hi Sam')]],
    ['--json', (io) => [draft(io), '--json']],
    ['stdin', (io) => ((io.stdinText = 'Hi from a pipe'), (io.stdinIsTTY = false), [])],
    ['--list', (io) => ['--list', list(io)]],
    ['--list --json', (io) => ['--list', list(io), '--json']],
    ['--list --for', (io) => ['--list', list(io), '--for', 'other', '--channel', 'email']],
    ['--list --no-wait --json', (io) => ['--list', list(io), '--no-wait', '--json']],
    ['a result with no message', (io) => [draft(io)], { optimizeResult: { ok: false, reason: 'optimizer_timeout', detail: 'Took too long.' } }],
    ['a refused flag', (io) => [draft(io), '--channel', 'fax']],
    ['a refused flag under --json', (io) => [draft(io), '--channel', 'fax', '--json']],
  ])('%s: the same requests, stdout and exit code, and one more line on stderr', async (_label, args, options) => {
    const now = await under('outbound', args, options)
    const old = await under('optimize', args, options)
    expect(old.stdout).toBe(now.stdout)
    expect(old.code).toBe(now.code)
    expect(old.requests).toEqual(now.requests)
    expect(old.stderr).toBe(NOTICE + now.stderr)
  })

  it('writes the results of a list to the same file as before', async () => {
    const old = await under('optimize', (io) => ['--list', list(io)])
    expect(old.stdout).toBe(`Results: ${join('HOME', 'project', 'drafts.optimized.csv')}\n`)
    expect(readFileSync(join(old.io.cwd, 'drafts.optimized.csv'), 'utf8').split('\n')[0]).toBe('message,optimized_message,status,summary,run_id,error')
  })

  it('--list --no-wait keeps the old name in the command on stdout, which a script may parse', async () => {
    const args = (io: FakeIo) => ['--list', list(io), '--no-wait']
    const now = await under('outbound', args)
    const old = await under('optimize', args)
    expect(now.stdout).toContain('\nGet the results: amdahl outbound --list ')
    expect(old.stdout).toBe(now.stdout.replace('amdahl outbound --list', 'amdahl optimize --list'))
    expect(old.stderr).toBe(NOTICE + now.stderr)
  })

  it('says the new name once for a pasted message, before the question, and stdout is the message', async () => {
    const io = await withKey()
    io.stdoutIsTTY = true
    io.answers.push('Hi Dana')
    const r = await cli(io, 'optimize')
    expect(r.code).toBe(0)
    expect(r.stdout).toBe('better: Hi Dana\n')
    expect(r.stderr.startsWith(NOTICE)).toBe(true)
    expect(r.stderr.split(NOTICE)).toHaveLength(2)
  })

  it('names the command the way it was started: npx -y amdahl outbound under npx', async () => {
    const old = await under('optimize', (io) => [draft(io)], {}, { npm_command: 'exec' })
    expect(old.stderr.split('\n')[0]).toBe('`optimize` is now `npx -y amdahl outbound`. The old name still works.')
  })
})

describe('the paths the CLI sends', () => {
  const paths = () => sent().map((q) => `${q.method} ${q.path.replace(/\?.*$/, '')}`)

  it('amdahl optimize, the old name, still works, and calls only the Outbound paths', async () => {
    const io = await withKey({ optimizeResult: { ok: true, message: 'm', run_id: KNOWN_RUN } })
    const one = await cli(io, 'optimize', write(io, 'draft.md', 'Hi Dana'))
    expect(one.code).toBe(0)
    expect(one.stdout).toBe('m\n')
    expect((await cli(io, 'optimize', '--list', write(io, 'drafts.csv', 'message\nHi Dana\n'))).code).toBe(0)
    expect((await cli(io, 'run', KNOWN_RUN)).code).toBe(0)
    expect((await cli(io, 'feedback', KNOWN_RUN, '--evidence', 'inferred', '--outcome', 'used')).code).toBe(0)
    const messages = paths().filter((p) => p.includes('/messages/'))
    expect(messages).toContain('POST /api/platform/v1/messages/outbound')
    expect(messages).toContain('POST /api/platform/v1/messages/outbound/batch')
    expect(messages.some((p) => p.startsWith('GET /api/platform/v1/messages/outbound/batches/'))).toBe(true)
    expect(messages).toContain(`GET /api/platform/v1/messages/outbound/runs/${KNOWN_RUN}`)
    expect(messages).toContain(`POST /api/platform/v1/messages/outbound/runs/${KNOWN_RUN}/feedback`)
    expect(messages.filter((p) => p.includes('optimize'))).toEqual([])
  })

  it('help names only outbound, and the help of the old name is the help of outbound', async () => {
    const help = async (...argv: string[]) => (await cli(fakeIo(), ...argv)).stdout
    const outbound = await help('outbound', '--help')
    expect(outbound).toContain('Usage: amdahl outbound ')
    expect(await help('optimize', '--help')).toBe(outbound)
    expect(await help('help', 'optimize')).toBe(outbound)
    for (const text of [outbound, await help('--help'), await help('keys', 'create', '--help'), await help('feedback', '--help')]) {
      expect(text).not.toMatch(/amdahl optimize\b|--preset optimize|--surface optimize|old (name|word)/)
      expect(text).not.toMatch(/^\s+optimize\b/m)
    }
  })

  // The server still answers the old paths, as deprecated ones, so a leftover would not fail in production.
  it('no source file names an old message path or an old tool', () => {
    const src = join(__dirname, '..', 'src')
    const old = /messages\\?\/optimize|\boptimize_(message|prompt)/
    const files = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts'))
    expect(files.length).toBeGreaterThan(20)
    expect(files.filter((f) => old.test(readFileSync(join(src, f), 'utf8')))).toEqual([])
  })
})

describe('the old words in other flags', () => {
  it.each(['outbound', 'optimize'])('feedback --rating --surface %s is sent as the surface the server knows', async (surface) => {
    const io = await withKey()
    const r = await cli(io, 'feedback', KNOWN_RUN, '--rating', 'up', '--surface', surface)
    expect(r.code).toBe(0)
    expect(r.stderr).toBe('')
    expect(JSON.parse(sent().find((q) => q.path === '/api/platform/v1/feedback')!.body)).toMatchObject({ surface: 'optimize', rating: 'up' })
  })

  it('a refused --surface lists outbound, not the old word', async () => {
    const io = await withKey()
    const r = await cli(io, 'feedback', KNOWN_RUN, '--rating', 'up', '--surface', 'email')
    expect(r.code).toBe(2)
    expect(r.stderr).toBe('Error: --surface must be one of: outbound, search, research, grade, lead_list, other.\n')
    expect(sent()).toEqual([])
  })

  it('runs lists an Outbound run as outbound; the file and --json keep optimize, which older versions read', async () => {
    const io = await withKey({ optimizeResult: { ok: true, message: 'm', run_id: KNOWN_RUN } })
    expect((await cli(io, 'outbound', write(io, 'draft.md', 'Hi Dana'))).code).toBe(0)
    expect((await cli(io, 'runs')).stdout).toMatch(new RegExp(`^${KNOWN_RUN}  \\S+ \\S+  outbound$`, 'm'))
    expect((await cli(io, 'runs', '--json')).json.runs).toMatchObject([{ run_id: KNOWN_RUN, kind: 'optimize' }])
    expect(readFileSync(join(io.env.XDG_CONFIG_HOME!, 'amdahl', 'runs.json'), 'utf8')).toContain('"optimize"')
  })
})
