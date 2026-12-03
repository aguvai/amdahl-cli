// `amdahl sequencers push --new-campaign`, `push --onto-leads` and `sequencers leads`,
// through the real command entry point against the mock server. Only the HTTP is faked.

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { cli, fakeIo, type FakeIo } from './helpers/fake-io'
import { API_KEY, startMockServer, type MockOptions, type MockServer } from './helpers/mock-server'

let server: MockServer | null = null
afterEach(async () => {
  await server?.close()
  server = null
})

const INSTANTLY = { id: '55555555-5555-4555-8555-555555555555', type: 'instantly', name: 'Instantly' }

async function withKey(options: MockOptions = {}): Promise<FakeIo> {
  server = await startMockServer({ sequencers: [INSTANTLY], ...options })
  const io = fakeIo({ AMDAHL_API_URL: server.url, AMDAHL_KEY: API_KEY })
  io.stdoutIsTTY = true
  return io
}

function leadFile(io: FakeIo, n: number, name = 'leads-other.csv'): string {
  const rows = Array.from({ length: n }, (_, i) => `l${i}@example.com,Ada,Lovelace,Acme,"Subject ${i}","Hi Ada,\nline ${i}"`)
  const path = join(io.cwd, name)
  writeFileSync(path, ['email,first_name,last_name,company,amdahl_subject,amdahl_message', ...rows].join('\n'))
  return path
}

const writes = () => (server?.log ?? []).filter((r) => (r.method === 'POST' || r.method === 'PATCH') && r.path.endsWith('/leads'))

describe('amdahl sequencers push --new-campaign', () => {
  it('shows the new campaign, the lead count and the choice, asks, and never starts the campaign', async () => {
    const io = await withKey({ notCopied: [] })
    io.answers.push('y')
    const r = await cli(io, 'sequencers', 'push', leadFile(io, 3), '--new-campaign', '--from-campaign', 'camp-paused')
    expect(r.code).toBe(0)
    expect(io.prompts).toEqual(['Make the campaign and add them? [y/N] '])
    expect(r.stderr).toContain('Make a new draft Instantly campaign "Amdahl_Q4 founders" and add 3 leads to it.')
    expect(r.stderr).toContain('It takes the schedule, the sending mailboxes and the wait days from "Q4 founders" when it can.')
    expect(r.stderr).toContain('Amdahl does not start the campaign or send an email.')
    expect(r.stdout).toContain('Made the draft campaign "Amdahl_Q4 founders" in Instantly (camp-new-1): https://app.instantly.ai/campaigns/camp-new-1')
    expect(r.stdout).toContain('Added 3.')
    expect(r.stdout).toContain('Copied from "Q4 founders": the schedule, the sending mailboxes and the wait days.')
    const sent = server?.pushes[0]
    expect(sent?.kind).toBe('new')
    expect(sent?.body.new_campaign).toEqual({ from_campaign_id: 'camp-paused' })
    expect(writes().map((w) => w.path)).toEqual([`/api/platform/v1/connections/${INSTANTLY.id}/campaigns/new/leads`])
  })

  it('names a campaign with the value of --new-campaign, and says in plain words what was not copied', async () => {
    const io = await withKey({ notCopied: ['schedule', 'wait_days'] })
    const r = await cli(io, 'sequencers', 'push', leadFile(io, 2), '--new-campaign', 'Q1 founders', '--from-campaign', 'camp-draft', '--yes')
    expect(r.code).toBe(0)
    expect(server?.pushes[0]?.body.new_campaign).toEqual({ name: 'Q1 founders', from_campaign_id: 'camp-draft' })
    expect(r.stdout).toContain('Made the draft campaign "Q1 founders"')
    expect(r.stdout).toContain('Not copied from "Draft run": the schedule and the wait days. Amdahl used placeholders: weekdays 09:00 to 17:00 and 3 days between emails. Set them in the sequencer before you start the campaign.')
  })

  it('needs a name or a campaign to copy from, before it sends anything', async () => {
    const io = await withKey()
    const r = await cli(io, 'sequencers', 'push', leadFile(io, 2), '--new-campaign', '--yes', '--json')
    expect(r.code).toBe(2)
    expect(r.json.error.message).toContain('A new campaign needs a name or --from-campaign')
    expect(writes()).toHaveLength(0)
  })

  it('takes exactly one of --campaign and --new-campaign, and --from-campaign only with --new-campaign', async () => {
    const io = await withKey()
    const file = leadFile(io, 2)
    const both = await cli(io, 'sequencers', 'push', file, '--campaign', 'camp-paused', '--new-campaign', 'X', '--yes')
    expect(both.code).toBe(2)
    expect(both.stderr).toContain('Use --campaign or --new-campaign, not both.')
    const alone = await cli(io, 'sequencers', 'push', file, '--campaign', 'camp-paused', '--from-campaign', 'camp-draft', '--yes')
    expect(alone.code).toBe(2)
    expect(alone.stderr).toContain('--from-campaign goes with --new-campaign.')
    const onto = await cli(io, 'sequencers', 'push', file, '--new-campaign', 'X', '--onto-leads', '--yes')
    expect(onto.code).toBe(2)
    expect(writes()).toHaveLength(0)
  })

  it('makes nothing when the person says no, or when there is no terminal and no --yes', async () => {
    const io = await withKey()
    const file = leadFile(io, 2)
    io.answers.push('n')
    const no = await cli(io, 'sequencers', 'push', file, '--new-campaign', 'X')
    expect(no.code).toBe(130)
    expect(no.stderr).toContain('Nothing was added.')
    io.stdinIsTTY = false
    const quiet = await cli(io, 'sequencers', 'push', file, '--new-campaign', 'X')
    expect(quiet.code).toBe(2)
    expect(writes()).toHaveLength(0)
  })

  it('sends more than 100 leads in calls of 100, the rest to the campaign the first call answered, each with its own key', async () => {
    const io = await withKey()
    const r = await cli(io, 'sequencers', 'push', leadFile(io, 230), '--new-campaign', 'Big', '--yes', '--json')
    expect(r.code).toBe(0)
    expect(server?.pushes.map((p) => [p.kind, p.campaign, p.body.leads.length])).toEqual([
      ['new', 'camp-new-1', 100],
      ['add', 'camp-new-1', 100],
      ['add', 'camp-new-1', 30],
    ])
    const keys = server?.pushes.map((p) => p.body.idempotency_key) ?? []
    expect(new Set(keys).size).toBe(3)
    expect(server?.pushes[1]?.body.new_campaign).toBeUndefined()
    expect(r.json).toMatchObject({ ok: true, campaign: { id: 'camp-new-1', name: 'Big', status: 'draft' }, counts: { added: 230, skipped: 0, failed: 0 } })
  })

  it('the same command again makes no second campaign and adds nothing twice', async () => {
    const io = await withKey()
    const file = leadFile(io, 150)
    await cli(io, 'sequencers', 'push', file, '--new-campaign', 'Big', '--yes', '--json')
    const again = await cli(io, 'sequencers', 'push', file, '--new-campaign', 'Big', '--yes', '--json')
    expect(again.code).toBe(0)
    expect(server?.pushes).toHaveLength(2)
    expect(again.json.campaign.id).toBe('camp-new-1')
  })

  it('refuses a lead with no subject before it sends anything', async () => {
    const io = await withKey()
    const path = join(io.cwd, 'nosubject.csv')
    writeFileSync(path, 'email,amdahl_message\na@example.com,Hi\n')
    const r = await cli(io, 'sequencers', 'push', path, '--new-campaign', 'X', '--yes')
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('Lead 1 of')
    expect(r.stderr).toContain('has no amdahl_subject')
    expect(writes()).toHaveLength(0)
  })

  it('refuses leads with a different number of emails before it sends anything', async () => {
    const io = await withKey()
    const path = join(io.cwd, 'odd.csv')
    writeFileSync(path, 'email,amdahl_subject,amdahl_message,amdahl_message_2\na@example.com,S,Hi,Again\nb@example.com,S,Hi,\n')
    const r = await cli(io, 'sequencers', 'push', path, '--new-campaign', 'X', '--yes')
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('has 1 email and lead 1 has 2')
    expect(writes()).toHaveLength(0)
  })

  it('refuses a lead that skips an email number before it sends anything', async () => {
    const io = await withKey()
    const path = join(io.cwd, 'gap.csv')
    writeFileSync(path, 'email,amdahl_subject,amdahl_message,amdahl_message_2,amdahl_message_3\na@example.com,S,Hi,Again,\nb@example.com,S,Hi,,Last\n')
    const r = await cli(io, 'sequencers', 'push', path, '--new-campaign', 'X', '--yes')
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('Lead 2 of')
    expect(r.stderr).toContain('has no amdahl_message_2, but it has a later email')
    expect(writes()).toHaveLength(0)
  })

  it('stops after the first call when the new campaign comes back with no id', async () => {
    const io = await withKey({ newCampaignNoId: true })
    const r = await cli(io, 'sequencers', 'push', leadFile(io, 150), '--new-campaign', 'Big', '--yes', '--json')
    expect(r.code).toBe(1)
    expect(r.json.error.code).toBe('unexpected_response')
    expect(r.json.error.message).toContain('sent no campaign id')
    expect(r.json.error.message).toContain('The new draft campaign "Big" exists in Instantly.')
    expect(writes().map((w) => w.path)).toEqual([`/api/platform/v1/connections/${INSTANTLY.id}/campaigns/new/leads`])
  })

  it('says the new campaign exists when a later call fails', async () => {
    const io = await withKey({ pushesBeforeLive: 1 })
    const r = await cli(io, 'sequencers', 'push', leadFile(io, 150), '--new-campaign', 'Big', '--yes', '--json')
    expect(r.code).toBe(1)
    expect(r.json.error.message).toContain('The new draft campaign "Big" (camp-new-1) exists')
    expect(r.json.error.message).toContain('--campaign camp-new-1')
  })
})

describe('amdahl sequencers push --onto-leads', () => {
  it('shows the campaign, the lead count and the choice, asks, and writes onto the leads with a PATCH', async () => {
    const io = await withKey({ unusedFields: ['amdahl_message_3'] })
    io.answers.push('y')
    const r = await cli(io, 'sequencers', 'push', leadFile(io, 3), '--campaign', 'camp-paused', '--onto-leads')
    expect(r.code).toBe(0)
    expect(io.prompts).toEqual(['Write the messages? [y/N] '])
    expect(r.stderr).toContain('Write the messages of 3 leads onto the leads already in the paused Instantly campaign "Q4 founders" (camp-paused).')
    expect(r.stderr).toContain('Amdahl does not start the campaign or send an email.')
    expect(r.stdout).toContain('Wrote the messages of 3 leads in "Q4 founders" in Instantly. 0 skipped, 0 failed.')
    expect(r.stdout).toContain('Amdahl did not use these fields: amdahl_message_3.')
    expect(writes().map((w) => w.method)).toEqual(['PATCH'])
    expect(server?.pushes[0]?.kind).toBe('update')
    expect(server?.pushes[0]?.body.leads[0]).toEqual({ email: 'l0@example.com', amdahl_subject: 'Subject 0', amdahl_message: 'Hi Ada,\nline 0' })
  })

  it('splits more than 100 leads into calls of 100, with --json counts', async () => {
    const io = await withKey()
    const r = await cli(io, 'sequencers', 'push', leadFile(io, 150), '--campaign', 'camp-draft', '--onto-leads', '--yes', '--json')
    expect(r.code).toBe(0)
    expect(server?.pushes.map((p) => [p.kind, p.body.leads.length])).toEqual([['update', 100], ['update', 50]])
    expect(r.json.counts).toEqual({ added: 0, updated: 150, skipped: 0, failed: 0 })
  })

  it('refuses a live campaign before it sends anything, and needs --campaign', async () => {
    const io = await withKey()
    const file = leadFile(io, 2)
    const live = await cli(io, 'sequencers', 'push', file, '--campaign', 'camp-live', '--onto-leads', '--yes', '--json')
    expect(live.code).toBe(1)
    expect(live.json.error.code).toBe('campaign_active')
    const none = await cli(io, 'sequencers', 'push', file, '--onto-leads', '--yes')
    expect(none.code).toBe(2)
    expect(none.stderr).toContain('--onto-leads needs --campaign')
    expect(writes()).toHaveLength(0)
  })

  it('writes nothing when the person says no', async () => {
    const io = await withKey()
    io.answers.push('n')
    const r = await cli(io, 'sequencers', 'push', leadFile(io, 2), '--campaign', 'camp-paused', '--onto-leads')
    expect(r.code).toBe(130)
    expect(writes()).toHaveLength(0)
  })
})

describe('amdahl sequencers leads', () => {
  it('reads every page by next_offset and prints who is in the campaign', async () => {
    const io = await withKey({ campaignLeads: 230 })
    const r = await cli(io, 'sequencers', 'leads', 'camp-paused')
    expect(r.code).toBe(0)
    const reads = (server?.log ?? []).filter((l) => l.method === 'GET' && l.path.includes('/campaigns/camp-paused/leads'))
    expect(reads.map((l) => l.query)).toEqual(['?offset=0&limit=100', '?offset=100&limit=100', '?offset=200&limit=100'])
    expect(r.stdout).toContain('230 leads in the Instantly campaign camp-paused:')
    expect(r.stdout).toContain('r0@example.com')
    expect(r.stdout).toContain('Ada No229')
    expect(r.stdout).toContain('acme.example')
    expect(r.stdout).toContain('Amdahl can write messages onto these leads: amdahl sequencers push <file> --campaign camp-paused --onto-leads')
  })

  it('says when the campaign cannot take a write onto its leads', async () => {
    const io = await withKey({ cannotUpdateLeads: true })
    const r = await cli(io, 'sequencers', 'leads', 'camp-paused')
    expect(r.stdout).toContain('3 leads in the Instantly campaign camp-paused:')
    expect(r.stdout).not.toContain('--onto-leads')
  })

  it('prints JSON with every page joined', async () => {
    const io = await withKey({ campaignLeads: 120 })
    const r = await cli(io, 'sequencers', 'leads', 'camp-paused', '--connection', 'instantly', '--json')
    expect(r.code).toBe(0)
    expect(r.json).toMatchObject({ ok: true, campaign_id: 'camp-paused', total_leads: 120, can_update_leads: true })
    expect(r.json.leads).toHaveLength(120)
    expect(r.json.connection.type).toBe('instantly')
  })

  it('needs one campaign id', async () => {
    const io = await withKey()
    const r = await cli(io, 'sequencers', 'leads')
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('Name one campaign.')
  })
})
