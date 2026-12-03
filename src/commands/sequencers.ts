// src/commands/sequencers.ts
//
// `amdahl sequencers campaigns [<connection>]`, `amdahl sequencers push
// <file|batch-id> --campaign <id>` and `amdahl sequencers leads <campaign-id>`:
// add leads, each with the message Amdahl wrote, to a campaign in a sequencer the
// workspace connected in the console (Instantly, Smartlead, lemlist, HeyReach,
// Amplemarket), and read who is in a campaign.
//
// `push` has three choices. `--campaign <id>` adds the leads to a paused or draft
// campaign. `--new-campaign [name] [--from-campaign <id>]` makes a new draft
// campaign and adds them to it (Instantly only for now). `--campaign <id>
// --onto-leads` writes the messages onto leads that are already in the campaign
// (Instantly only for now). The server holds the rule for each; the CLI never
// starts a campaign.
//
// The server holds every rule: the credential needs `sequencers:push`, one call
// adds at most 100 leads, and only to a campaign the vendor reports paused or
// draft. Amdahl never starts the campaign or sends an email. The CLI reads the
// campaign first and says its name, its status and how many leads it will add,
// then asks before it sends anything; `--yes` skips the question for a script,
// and with no terminal and no `--yes` it sends nothing (exit 2).
//
// The leads come from a CSV or JSONL file with an `amdahl_message` column (the
// file `amdahl outbound --list <list> --for other` writes), or from a finished
// batch and the list it was written from (`<batch-id> --list <list>`), read the
// way `--for` reads it: only messages Amdahl wrote, with a contact for the
// channel. More than 100 leads go in calls of 100. Each call's idempotency key
// comes from the connection, the campaign and the leads, so running the same
// command again adds nothing twice.

import { createHash } from 'node:crypto'
import { extname } from 'node:path'
import { amdahlCommand } from '../command-name'
import { apiClient, call, resolveCredential, type Credential, type Ctx } from '../context'
import { CliError, EXIT, usageError } from '../errors'
import { readTextFile } from '../files'
import { buildSendToFile, leftOutLine, planSendTo, presetFor, writtenOf, type LeftOut } from '../send-to'
import { canAsk } from '../terminal'
import { clip, count, field, record, records } from '../text'
import { allItems, csvDelimiter, parseCsv, readList } from './batch'

const PLATFORM = '/api/platform/v1'

/** The connector types that take leads. */
export const SEQUENCER_TYPES = ['instantly', 'smartlead', 'lemlist', 'heyreach', 'amplemarket']

/** The most leads one call adds with a key or a sign-in (the server's cap). */
export const LEADS_PER_CALL = 100

/** The most leads one command adds: the console's cap for one push. */
export const MAX_LEADS = 1000

/** The campaign states the server accepts from a key or a sign-in. */
const OPEN_STATES = new Set(['paused', 'draft'])

const STATUS_WORDS: Record<string, string> = { paused: 'paused', draft: 'draft', active: 'live', other: 'status unknown' }

const BATCH_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** How many times `push` reads one push while it waits for it to finish (20 seconds each). */
const MAX_READS = 30

/** A lead holds up to 10 emails: email 1 has no number, the others end in _2 to _10. */
const MAX_EMAILS = 10
const numbered = (name: string) => [name, ...Array.from({ length: MAX_EMAILS - 1 }, (_, i) => `${name}_${i + 2}`)]
const SUBJECT_FIELDS = numbered('amdahl_subject')
const MESSAGE_FIELDS = numbered('amdahl_message')

const LEAD_FIELDS: string[] = ['email', 'first_name', 'last_name', 'company', 'linkedin_url', ...SUBJECT_FIELDS, ...MESSAGE_FIELDS]
type Lead = Record<string, string | undefined>

/** Header spellings, as snake_case, for each lead field: the `--for` files name some fields their tool's way. */
const HEADER_NAMES: Record<string, string[]> = {
  email: ['email', 'email_address', 'work_email'],
  first_name: ['first_name', 'firstname'],
  last_name: ['last_name', 'lastname'],
  company: ['company', 'company_name', 'companyname'],
  linkedin_url: ['linkedin_url', 'linkedinurl', 'linkedin', 'linkedin_profile'],
}
const headerNames = (f: string) => HEADER_NAMES[f] ?? [f]

/** The fields a write onto leads that are already in a campaign takes. */
const ONTO_FIELDS = ['email', ...SUBJECT_FIELDS, ...MESSAGE_FIELDS]

interface Connection {
  id: string
  type: string
  name: string
}

interface Campaign {
  id: string
  name: string
  status: string
  url: string
}

const snake = (h: string) =>
  h
    .replace(/^﻿/, '')
    .trim()
    .replace(/([a-z])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')

// ---- The connection and the campaign ----

/** The workspace's sequencer connections. */
async function sequencerConnections(client: ReturnType<typeof apiClient>): Promise<Connection[]> {
  const body = await call(() => client.request<unknown>(`${PLATFORM}/connections`))
  return records(Array.isArray(body) ? body : record(body)?.connections)
    .map((c) => {
      const type = field(c.connector_type) || field(record(c.connector)?.type)
      return { id: field(c.id), type, name: field(record(c.connector)?.name) || field(c.name) || type }
    })
    .filter((c) => c.id && SEQUENCER_TYPES.includes(c.type))
}

/** The connection a person named (its id or its type), or the only one there is. */
async function pickConnection(client: ReturnType<typeof apiClient>, wanted: string | undefined): Promise<Connection> {
  const all = await sequencerConnections(client)
  if (all.length === 0) {
    throw new CliError('no_sequencer', 'This workspace has no sequencer connected.', EXIT.general, `Connect Instantly, Smartlead, lemlist, HeyReach or Amplemarket in the console: ${amdahlCommand('connect instantly')}`)
  }
  const list = all.map((c) => `${c.type} (${c.id})`).join(', ')
  if (!wanted) {
    if (all.length === 1 && all[0]) return all[0]
    throw usageError('This workspace has more than one sequencer connected. Name one.', `Connected: ${list}`)
  }
  const key = wanted.trim().toLowerCase()
  const byId = all.find((c) => c.id.toLowerCase() === key)
  if (byId) return byId
  const byType = all.filter((c) => c.type === key || c.name.toLowerCase() === key)
  if (byType.length === 1 && byType[0]) return byType[0]
  if (byType.length > 1) throw usageError(`This workspace has more than one ${byType[0]?.name ?? key} connection. Name it by id.`, `Connected: ${list}`)
  throw usageError(`No sequencer connection matches "${clip(wanted, 60)}".`, `Connected: ${list}`)
}

async function readCampaigns(client: ReturnType<typeof apiClient>, connection: Connection): Promise<Campaign[]> {
  const body = await call(() => client.request<unknown>(`${PLATFORM}/connections/${encodeURIComponent(connection.id)}/campaigns`))
  return records(record(body)?.campaigns).map((c) => ({ id: field(c.id), name: field(c.name), status: field(c.status), url: field(c.url) }))
}

const statusWord = (status: string) => STATUS_WORDS[status] ?? status

/** `amdahl sequencers campaigns [<connection>]`. */
export async function sequencersCampaigns(ctx: Ctx, args: string[]): Promise<number> {
  if (args.length > 1) throw usageError('Name one connection at a time.', `Usage: ${amdahlCommand('sequencers campaigns [<connection>]')}`)
  const client = apiClient(ctx, await resolveCredential(ctx))
  const connection = await pickConnection(client, args[0])
  const campaigns = await readCampaigns(client, connection)
  if (ctx.out.json) {
    ctx.out.result({ ok: true, connection, campaigns })
    return EXIT.ok
  }
  if (campaigns.length === 0) {
    ctx.out.result({}, `${connection.name} has no campaigns yet. Create one there, and leave it paused or as a draft.`)
    return EXIT.ok
  }
  const width = Math.max(...campaigns.map((c) => [...c.id].length))
  const lines = campaigns.map((c) => `${c.id.padEnd(width)}  ${clip(c.name, 40)}  (${statusWord(c.status)})`)
  const note = `Leads can be added to a paused or draft campaign: ${amdahlCommand(`sequencers push <file> --campaign <id>${args[0] ? ` --connection ${connection.type}` : ''}`)}`
  ctx.out.result({}, [`${connection.name} campaigns:`, ...lines, '', note].join('\n'))
  return EXIT.ok
}

// ---- The leads ----

interface LeadsRead {
  leads: Lead[]
  leftOut: LeftOut | null
  channel: string
}

function leadOf(get: (f: string) => string): Lead {
  const lead: Lead = {}
  for (const f of LEAD_FIELDS) {
    const value = get(f).trim()
    if (value) lead[f] = f.startsWith('amdahl_message') ? get(f).replace(/\r\n?/g, '\n').trim() : value
  }
  return lead
}

/** A lead file: CSV with an `amdahl_message` column, or JSONL with one lead object a line. */
function leadsFromFile(path: string): Lead[] {
  const text = readTextFile(path)
  const ext = extname(path).toLowerCase()
  if (ext === '.jsonl' || ext === '.ndjson' || (ext !== '.csv' && text.trimStart().startsWith('{'))) {
    return text
      .split(/\r?\n/)
      .map((line, i) => ({ line, i }))
      .filter(({ line }) => line.trim())
      .map(({ line, i }) => {
        let obj: Record<string, unknown> | null = null
        try {
          obj = record(JSON.parse(line))
        } catch {
          obj = null
        }
        if (!obj) throw usageError(`Line ${i + 1} of ${path} is not a JSON object.`)
        const o = obj
        return leadOf((f) => field(o[f]))
      })
  }
  const { rows } = parseCsv(text, csvDelimiter(text))
  const [header, ...body] = rows
  if (!header) throw usageError(`${path} is empty.`)
  const names = header.map(snake)
  const col = Object.fromEntries(LEAD_FIELDS.map((f) => [f, names.findIndex((n) => headerNames(f).includes(n))])) as Record<string, number>
  if ((col.amdahl_message ?? -1) < 0) {
    throw usageError(
      `${path} has no amdahl_message column.`,
      `Push a file that holds the messages Amdahl wrote: ${amdahlCommand('outbound --list <list.csv> --for other')} writes one, or push a finished batch with ${amdahlCommand('sequencers push <batch-id> --list <list.csv> --campaign <id>')}.`
    )
  }
  return body.map((cells) => leadOf((f) => ((col[f] ?? -1) >= 0 ? (cells[col[f] ?? 0] ?? '') : '')))
}

/** A finished batch and its list, read the way `--for other` reads them. */
async function leadsFromBatch(ctx: Ctx, credential: Credential, id: string, listPath: string, flagChannel: string | undefined): Promise<LeadsRead> {
  const list = readList(listPath)
  const preset = presetFor('other')
  if (!preset) throw new Error('the other preset is missing')
  const plan = planSendTo(preset, list, flagChannel)
  const { batch, items } = await allItems(ctx, credential, id)
  if (batch.status !== 'completed') {
    throw new CliError('batch_not_done', `Batch ${id} is not finished yet.`, EXIT.general, `Wait for it: ${amdahlCommand(`outbound --batch ${id} --list ${listPath}`)}`)
  }
  if (items.length !== (list.rows ?? []).length) {
    throw usageError(`Batch ${id} has ${count(items.length, 'message')} and ${listPath} has ${count((list.rows ?? []).length, 'row')}.`, 'Use the list the batch was written from.')
  }
  const byIndex = new Map(items.map((i) => [i.index, i]))
  const built = buildSendToFile({
    path: list.path,
    headers: list.header ?? [],
    rows: (list.rows ?? []).map((cells, i) => ({ cells, written: writtenOf(byIndex.get(i)) })),
    channel: plan.channel,
    preset,
  })
  const { rows } = parseCsv(built.csv)
  const [header, ...body] = rows
  const names = (header ?? []).map(snake)
  const at = (cells: string[], f: string) => (names.indexOf(f) >= 0 ? (cells[names.indexOf(f)] ?? '') : '')
  return { leads: body.map((cells) => leadOf((f) => at(cells, f))), leftOut: built.leftOut, channel: plan.channel }
}

type Mode = 'add' | 'new' | 'update'

/** How many emails a lead carries: the message fields it has. */
const emailsOf = (l: Lead) => MESSAGE_FIELDS.filter((f) => l[f]).length
const gapIn = (l: Lead) => MESSAGE_FIELDS.find((f, i) => !l[f] && MESSAGE_FIELDS.slice(i + 1).some((later) => l[later]))

/** Refuse a lead file the server would refuse, before anything is sent. */
function checkLeads(leads: Lead[], source: string, mode: Mode): void {
  if (leads.length === 0) throw usageError(`${source} has no leads with a message.`)
  if (leads.length > MAX_LEADS) throw usageError(`${source} has ${count(leads.length, 'lead')}. One command adds up to ${MAX_LEADS.toLocaleString('en-US')}.`, 'Split the file.')
  const missing = leads.findIndex((l) => !l.amdahl_message)
  if (missing >= 0) throw usageError(`Lead ${missing + 1} of ${source} has no amdahl_message.`)
  const noContact = leads.findIndex((l) => (mode === 'update' ? !l.email : !l.email && !l.linkedin_url))
  if (noContact >= 0) throw usageError(`Lead ${noContact + 1} of ${source} has no email${mode === 'update' ? '' : ' and no LinkedIn URL'}.`)
  if (mode === 'new') {
    const noSubject = leads.findIndex((l) => !l.amdahl_subject)
    if (noSubject >= 0) throw usageError(`Lead ${noSubject + 1} of ${source} has no amdahl_subject.`, 'A new campaign has one email step for each email, and each step needs a subject.')
    const gap = leads.findIndex((l) => gapIn(l))
    if (gap >= 0) throw usageError(`Lead ${gap + 1} of ${source} has no ${gapIn(leads[gap] ?? {})}, but it has a later email.`, 'Number the emails with no gap: amdahl_message, amdahl_message_2, amdahl_message_3.')
    const first = emailsOf(leads[0] ?? {})
    const odd = leads.findIndex((l) => emailsOf(l) !== first)
    if (odd >= 0) throw usageError(`Lead ${odd + 1} of ${source} has ${count(emailsOf(leads[odd] ?? {}), 'email')} and lead 1 has ${first}.`, 'In a new campaign every lead needs the same number of emails.')
  }
}

/** The idempotency key of one call: the same leads into the same campaign always get the same key. */
export function pushKey(connectionId: string, campaignId: string, leads: Lead[], part: number, mode: Mode = 'add', extra = ''): string {
  const parts: unknown[] = [connectionId, campaignId, leads]
  if (mode !== 'add') parts.push(mode, extra)
  const digest = createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 40)
  return `cli-${digest}-${part}`
}

// ---- The push ----

interface PushResult {
  push_id: string
  status: string
  counts: { added: number; updated?: number; skipped: number; failed: number }
}

async function waitForPush(ctx: Ctx, client: ReturnType<typeof apiClient>, connection: Connection, pushId: string, mode: Mode): Promise<PushResult> {
  let read: Record<string, unknown> = {}
  for (let i = 0; i < MAX_READS; i++) {
    read = await call(() => client.request<Record<string, unknown>>(`${PLATFORM}/connections/${encodeURIComponent(connection.id)}/pushes/${encodeURIComponent(pushId)}?wait_ms=20000`))
    if (read.status === 'done' || read.status === 'failed') break
  }
  const c = record(read.counts) ?? {}
  const n = (v: unknown) => (typeof v === 'number' ? v : 0)
  const counts = mode === 'update' ? { added: n(c.added), updated: n(c.updated), skipped: n(c.skipped), failed: n(c.failed) } : { added: n(c.added), skipped: n(c.skipped), failed: n(c.failed) }
  return { push_id: pushId, status: field(read.status), counts }
}

const SETTING_WORDS: Record<string, string> = { schedule: 'the schedule', mailboxes: 'the sending mailboxes', wait_days: 'the wait days' }
const PLACEHOLDER_WORDS: Record<string, string> = { schedule: 'weekdays 09:00 to 17:00', mailboxes: 'no sending mailbox', wait_days: '3 days between emails' }
const SETTINGS = ['schedule', 'mailboxes', 'wait_days']

const andList = (items: string[]) => (items.length < 2 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`)

/** What a new campaign took from its source campaign, and what it set to a placeholder, in plain words. */
function notCopiedLine(notCopied: string[], fromName: string): string {
  const kept = SETTINGS.filter((k) => !notCopied.includes(k))
  const lost = SETTINGS.filter((k) => notCopied.includes(k))
  const parts: string[] = []
  if (kept.length) parts.push(`Copied from "${clip(fromName, 60)}": ${andList(kept.map((k) => SETTING_WORDS[k] ?? k))}.`)
  if (lost.length) {
    parts.push(
      `Not copied from "${clip(fromName, 60)}": ${andList(lost.map((k) => SETTING_WORDS[k] ?? k))}. Amdahl used placeholders: ${andList(lost.map((k) => PLACEHOLDER_WORDS[k] ?? k))}. Set them in the sequencer before you start the campaign.`
    )
  }
  return parts.join(' ')
}

interface Target {
  id: string
  name: string
  status: string
  url: string
}

/** `amdahl sequencers push <file|batch-id> (--campaign <id> [--onto-leads] | --new-campaign [name] [--from-campaign <id>]) [--connection <c>] [--list <file>] [--channel email|linkedin] [--yes]`. */
export async function sequencersPush(ctx: Ctx, args: string[]): Promise<number> {
  const usage = `Usage: ${amdahlCommand('sequencers push <file|batch-id> --campaign <id> [--onto-leads] [--connection <id|type>] [--yes]')}\n       ${amdahlCommand('sequencers push <file|batch-id> --new-campaign [name] [--from-campaign <id>] [--connection <id|type>] [--yes]')}`
  const source = args[0]
  if (!source || args.length > 1) throw usageError('Name one lead file or one batch id.', `${usage}\nPut the file or batch id first: --new-campaign takes the next word as the name.`)
  const campaignId = typeof ctx.flags.campaign === 'string' ? ctx.flags.campaign.trim() : ''
  const newFlag = ctx.flags['new-campaign']
  const wantsNew = newFlag !== undefined && newFlag !== false
  const newName = typeof newFlag === 'string' ? newFlag.trim() : ''
  const fromId = typeof ctx.flags['from-campaign'] === 'string' ? ctx.flags['from-campaign'].trim() : ''
  const onto = ctx.flags['onto-leads'] === true
  if (onto && !campaignId) throw usageError('--onto-leads needs --campaign: it writes onto leads that are already in a campaign.', usage)
  if (campaignId && wantsNew) throw usageError('Use --campaign or --new-campaign, not both.', usage)
  if (!campaignId && !wantsNew) throw usageError('--campaign or --new-campaign is required.', `List the campaigns: ${amdahlCommand('sequencers campaigns')}`)
  if (fromId && !wantsNew) throw usageError('--from-campaign goes with --new-campaign.', usage)
  if (wantsNew && !newName && !fromId) throw usageError('A new campaign needs a name or --from-campaign.', 'Pass --new-campaign "<name>", or --from-campaign <id> to name it Amdahl_<that campaign\'s name>.')
  const mode: Mode = wantsNew ? 'new' : onto ? 'update' : 'add'
  const yes = ctx.flags.yes === true
  if (!yes && !canAsk(ctx)) throw usageError(`Nothing was ${mode === 'update' ? 'written' : 'added'}: this needs a yes.`, 'Run it at a terminal to answer the question, or pass --yes.')
  const flagChannel = typeof ctx.flags.channel === 'string' ? ctx.flags.channel : undefined
  if (flagChannel !== undefined && flagChannel !== 'email' && flagChannel !== 'linkedin') throw usageError('--channel must be email or linkedin.')
  const listPath = typeof ctx.flags.list === 'string' ? ctx.flags.list : undefined
  const isBatch = BATCH_ID.test(source)
  if (isBatch && !listPath) throw usageError('A batch holds no email addresses: name the list it was written from with --list <file>.', usage)
  if (!isBatch && listPath) throw usageError('--list goes with a batch id, not a lead file.', usage)

  const credential = await resolveCredential(ctx)
  const client = apiClient(ctx, credential)
  const read: LeadsRead = isBatch ? await leadsFromBatch(ctx, credential, source, listPath ?? '', flagChannel) : { leads: leadsFromFile(source), leftOut: null, channel: flagChannel ?? '' }
  checkLeads(read.leads, isBatch ? `Batch ${source}` : source, mode)

  const connection = await pickConnection(client, typeof ctx.flags.connection === 'string' ? ctx.flags.connection : undefined)
  const campaigns = await readCampaigns(client, connection)
  const notFound = (id: string) =>
    new CliError('campaign_not_found', `${connection.name} has no campaign with the id ${clip(id, 60)}.`, EXIT.general, `List them: ${amdahlCommand(`sequencers campaigns ${connection.type}`)}`)
  const from = fromId ? campaigns.find((c) => c.id === fromId) : undefined
  if (fromId && !from) throw notFound(fromId)
  const plannedName = newName || `Amdahl_${from?.name ?? ''}`.slice(0, 200)
  let target: Target | null = null
  if (mode !== 'new') {
    const campaign = campaigns.find((c) => c.id === campaignId)
    if (!campaign) throw notFound(campaignId)
    if (!OPEN_STATES.has(campaign.status)) {
      throw new CliError(
        campaign.status === 'active' ? 'campaign_active' : 'campaign_status_unknown',
        `"${clip(campaign.name, 60)}" is ${campaign.status === 'active' ? 'live' : 'in a state Amdahl cannot read'}. Leads can be ${mode === 'update' ? 'written onto' : 'added'} only in a paused or draft campaign.`,
        EXIT.general,
        `Pause it in the sequencer, or pick another campaign. Nothing was ${mode === 'update' ? 'written' : 'added'}.`
      )
    }
    target = campaign
  }

  const calls = Math.ceil(read.leads.length / LEADS_PER_CALL)
  const inCalls = calls > 1 ? `, in ${calls} calls of up to ${LEADS_PER_CALL}` : ''
  const summary =
    mode === 'new'
      ? `Make a new draft ${connection.name} campaign "${clip(plannedName, 60)}" and add ${count(read.leads.length, 'lead')} to it${inCalls}.`
      : mode === 'update'
        ? `Write the messages of ${count(read.leads.length, 'lead')} onto the leads already in the ${statusWord(target?.status ?? '')} ${connection.name} campaign "${clip(target?.name ?? '', 60)}" (${target?.id})${inCalls}.`
        : `Add ${count(read.leads.length, 'lead')} to the ${statusWord(target?.status ?? '')} ${connection.name} campaign "${clip(target?.name ?? '', 60)}" (${target?.id})${inCalls}.`
  const other = presetFor('other')
  const left = read.leftOut && other ? leftOutLine(read.leftOut, read.channel === 'linkedin' ? 'linkedin' : 'email', other) : null
  if (!yes) {
    ctx.out.info(summary)
    if (mode === 'new') {
      ctx.out.info(from ? `It takes the schedule, the sending mailboxes and the wait days from "${clip(from.name, 60)}" when it can.` : `It has no source campaign, so it uses placeholders: ${PLACEHOLDER_WORDS.schedule}, ${PLACEHOLDER_WORDS.wait_days} and ${PLACEHOLDER_WORDS.mailboxes}.`)
    }
    if (left) ctx.out.info(left)
    const first = read.leads[0]
    if (first) ctx.out.info(`First lead: ${first.email ?? first.linkedin_url}${first.amdahl_subject ? `, subject "${clip(first.amdahl_subject, 60)}"` : ''}.`)
    ctx.out.info(mode === 'add' ? 'Amdahl adds the leads only. It does not start the campaign or send an email.' : 'Amdahl does not start the campaign or send an email.')
    const question = mode === 'new' ? 'Make the campaign and add them? [y/N] ' : mode === 'update' ? 'Write the messages? [y/N] ' : 'Add them? [y/N] '
    const answer = (await ctx.io.prompt(question)).trim().toLowerCase()
    if (answer !== 'y' && answer !== 'yes') throw new CliError('cancelled', mode === 'update' ? 'Nothing was written.' : 'Nothing was added.', EXIT.cancelled)
  }

  const pushes: PushResult[] = []
  let made: Target | null = null
  let notCopied: string[] | null = null
  const unused = new Set<string>()
  const sum = () => pushes.reduce((t, p) => ({ added: t.added + p.counts.added, updated: t.updated + (p.counts.updated ?? 0), skipped: t.skipped + p.counts.skipped, failed: t.failed + p.counts.failed }), { added: 0, updated: 0, skipped: 0, failed: 0 })
  const totals = () => {
    const t = sum()
    return mode === 'update' ? t : { added: t.added, skipped: t.skipped, failed: t.failed }
  }
  const keyBase = mode === 'new' ? `${newName}\u0000${fromId}` : ''
  for (let part = 0; part < calls; part++) {
    const slice = read.leads.slice(part * LEADS_PER_CALL, (part + 1) * LEADS_PER_CALL)
    const leads = mode === 'update' ? slice.map((l) => Object.fromEntries(ONTO_FIELDS.filter((f) => l[f]).map((f) => [f, l[f]]))) : slice
    const base = `${PLATFORM}/connections/${encodeURIComponent(connection.id)}/campaigns`
    const creating = mode === 'new' && part === 0
    const aim: Target | null = made ?? target
    const idempotency_key = pushKey(connection.id, mode === 'new' ? 'new' : (aim?.id ?? ''), read.leads, part, mode, keyBase)
    try {
      if (!creating && !aim?.id) throw new CliError('unexpected_response', `The server made the new campaign but sent no campaign id, so the leads after lead ${part * LEADS_PER_CALL} were not sent.`, EXIT.general, `Find the campaign in ${connection.name}: ${amdahlCommand(`sequencers campaigns ${connection.type}`)}`)
      const started: Record<string, unknown> = await call(() =>
        client.request<Record<string, unknown>>(`${base}/${creating ? 'new' : encodeURIComponent(aim?.id ?? '')}/leads`, {
          method: mode === 'update' ? 'PATCH' : 'POST',
          body: creating ? { leads, idempotency_key, new_campaign: { ...(newName ? { name: newName } : {}), ...(fromId ? { from_campaign_id: fromId } : {}) } } : { leads, idempotency_key },
        })
      )
      if (creating) {
        const c = record(started.campaign) ?? {}
        made = { id: field(c.id), name: field(c.name) || plannedName, status: field(c.status) || 'draft', url: field(c.url) }
        notCopied = Array.isArray(started.not_copied) ? started.not_copied.filter((v): v is string => typeof v === 'string') : null
      }
      if (Array.isArray(started.unused_fields)) for (const f of started.unused_fields) if (typeof f === 'string') unused.add(f)
      const pushId = field(started.push_id)
      if (calls > 1 && !ctx.out.json) ctx.out.info(`Call ${part + 1} of ${calls} sent.`)
      pushes.push(await waitForPush(ctx, client, connection, pushId, mode))
    } catch (err) {
      // An earlier call already changed the campaign: say so, so nobody reads the error as "nothing was added".
      if ((part > 0 || made) && err instanceof CliError) {
        const done = sum()
        const doneWhat = mode === 'update' ? `wrote ${done.updated}` : `added ${done.added}`
        const exists = !made ? '' : made.id ? ` The new draft campaign "${clip(made.name, 60)}" (${made.id}) exists: add the rest to it with --campaign ${made.id}.` : ` The new draft campaign "${clip(made.name, 60)}" exists in ${connection.name}.`
        throw new CliError(
          err.code,
          `${err.message} ${part > 0 ? `Calls 1 to ${part} of ${calls} already ${doneWhat} in "${clip((made ?? target)?.name ?? '', 60)}" (${done.skipped} skipped, ${done.failed} failed); the leads after lead ${part * LEADS_PER_CALL} were not sent.` : ''}${exists}`.replace(/ +/g, ' ').trim(),
          err.exit,
          err.hint,
          err.detail,
          { ...err.data, counts: totals(), pushes, ...(made ? { campaign: made } : {}) }
        )
      }
      throw err
    }
  }
  const total = sum()
  const ok = pushes.every((p) => p.status === 'done')
  const aimed = made ?? target
  const lines: string[] = []
  if (mode === 'new' && made) lines.push(`Made the draft campaign "${clip(made.name, 60)}" in ${connection.name}${made.id ? ` (${made.id})` : ''}${made.url ? `: ${made.url}` : '.'}`)
  if (mode === 'update') {
    lines.push(`Wrote the messages of ${count(total.updated, 'lead')} in "${clip(aimed?.name ?? '', 60)}" in ${connection.name}. ${total.skipped} skipped, ${total.failed} failed.`)
    if (unused.size) lines.push(`Amdahl did not use these fields: ${[...unused].join(', ')}.`)
  } else {
    lines.push(
      mode === 'new'
        ? `Added ${total.added}. ${total.skipped} skipped (already in the campaign), ${total.failed} failed.`
        : `Added ${total.added} to "${clip(aimed?.name ?? '', 60)}" in ${connection.name}. ${total.skipped} skipped (already in the campaign), ${total.failed} failed.`
    )
  }
  if (mode === 'new' && notCopied && from) lines.push(notCopiedLine(notCopied, from.name))
  if (!ok) {
    lines.push('A push did not finish. Read it again in a minute, or check the campaign in the sequencer before you push the same leads again.')
    if (mode === 'new' && made) lines.push(`The new draft campaign exists: add the leads to it with --campaign ${made.id}.`)
  }
  lines.push('Amdahl did not start the campaign: start it in the sequencer when the messages look right.')
  ctx.out.result(
    { ok, connection, campaign: aimed, counts: totals(), pushes, left_out: read.leftOut, ...(mode === 'new' ? { not_copied: notCopied } : {}), ...(mode === 'update' ? { unused_fields: [...unused] } : {}) },
    lines.join('\n')
  )
  return ok ? EXIT.ok : EXIT.general
}

// ---- Who is in a campaign ----

/** The most pages one `leads` read follows: the sequencer reach is 5,000 leads. */
const MAX_PAGES = 60

/** `amdahl sequencers leads <campaign-id> [--connection <id|type>]`. */
export async function sequencersLeads(ctx: Ctx, args: string[]): Promise<number> {
  const campaignId = args[0]?.trim()
  if (!campaignId || args.length > 1) throw usageError('Name one campaign.', `Usage: ${amdahlCommand('sequencers leads <campaign-id> [--connection <id|type>]')}`)
  const client = apiClient(ctx, await resolveCredential(ctx))
  const connection = await pickConnection(client, typeof ctx.flags.connection === 'string' ? ctx.flags.connection : undefined)
  const leads: Record<string, unknown>[] = []
  let offset = 0
  let total = 0
  let canUpdate = false
  let more = false
  for (let page = 0; page < MAX_PAGES; page++) {
    const body = record(
      await call(() => client.request<unknown>(`${PLATFORM}/connections/${encodeURIComponent(connection.id)}/campaigns/${encodeURIComponent(campaignId)}/leads?offset=${offset}&limit=${LEADS_PER_CALL}`))
    )
    leads.push(...records(body?.leads))
    total = typeof body?.total_leads === 'number' ? body.total_leads : leads.length
    canUpdate = body?.can_update_leads === true
    const next = body?.next_offset
    more = false
    if (typeof next === 'number' && next > offset) {
      offset = next
      more = true
    } else break
  }
  const complete = !more && leads.length >= total
  if (ctx.out.json) {
    ctx.out.result({ ok: true, connection, campaign_id: campaignId, total_leads: total, can_update_leads: canUpdate, truncated: !complete, leads })
    return EXIT.ok
  }
  if (leads.length === 0) {
    ctx.out.result({}, `No leads in the ${connection.name} campaign ${campaignId}.`)
    return EXIT.ok
  }
  const rows = leads.map((l) => {
    const name = [field(l.first_name), field(l.last_name)].filter(Boolean).join(' ')
    return [field(l.email) || field(l.linkedin_url), name, field(l.company), field(l.company_website)]
  })
  const widths = [0, 1, 2].map((c) => Math.max(...rows.map((r) => [...(r[c] ?? '')].length)))
  const lines = rows.map((r) => [0, 1, 2].map((c) => (r[c] ?? '').padEnd(widths[c] ?? 0)).join('  ').concat(r[3] ? `  ${r[3]}` : '').trimEnd())
  const out = [`${count(total, 'lead')} in the ${connection.name} campaign ${campaignId}:`, ...lines]
  if (!complete) out.push('', `Showing ${leads.length} of ${total}: the sequencer read stops there.`)
  if (canUpdate) out.push('', `Amdahl can write messages onto these leads: ${amdahlCommand(`sequencers push <file> --campaign ${campaignId} --onto-leads`)}`)
  ctx.out.result({}, out.join('\n'))
  return EXIT.ok
}
