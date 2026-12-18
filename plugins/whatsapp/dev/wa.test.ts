import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import * as wa from '../wa.ts'

const WA = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'wa.ts')
const DM = '34600000001@s.whatsapp.net'
const LID = '99887766@lid'
const GROUP = '120363000000000001@g.us'

function store() {
  const p = wa.paths(fs.mkdtempSync(path.join(os.tmpdir(), 'wa-test-')))
  wa.prepareState(p)
  return { p, db: wa.openStore(p.db) }
}

const msg = (chat: string, id: string, message: any, o: any = {}) => ({
  key: { remoteJid: chat, id, fromMe: !!o.fromMe, participant: o.participant, remoteJidAlt: o.alt },
  messageTimestamp: o.ts ?? 1_700_000_000,
  message,
  pushName: o.pushName,
})

const rows = (db: any, sql: string, ...a: any[]) => db.prepare(sql).all(...a)
const texts = (db: any) => rows(db, 'SELECT id, text, kind FROM messages ORDER BY id').map((r: any) => `${r.id}:${r.kind}:${r.text}`)

test('history sync stores chats, contacts and messages, and skips status, channels and duplicates', () => {
  const { db } = store()
  wa.applyEvents(db, {
    'messaging-history.set': {
      chats: [{ id: GROUP, name: 'Family' }, { id: 'status@broadcast' }],
      contacts: [{ id: DM, name: 'Anna Smith' }],
      messages: [
        msg(DM, 'A1', { conversation: 'hello invoice' }),
        msg(DM, 'A1', { conversation: 'duplicate' }),
        msg('status@broadcast', 'S1', { conversation: 'status' }),
        msg('123@newsletter', 'N1', { conversation: 'channel' }),
        msg(GROUP, 'G1', { extendedTextMessage: { text: 'group text' } }, { participant: DM }),
        msg(DM, 'P1', { protocolMessage: { type: 0 } }),
        msg(DM, 'R1', { reactionMessage: { text: '👍' } }),
      ],
    },
  })
  assert.deepEqual(texts(db), ['A1:text:hello invoice', 'G1:text:group text'])
  assert.deepEqual(rows(db, 'SELECT jid FROM chats ORDER BY jid').map((r: any) => r.jid), [GROUP, DM])
  const lines = wa.chatsLines(db, {})
  assert.match(lines.join('\n'), /Family/)
  assert.match(lines.join('\n'), /Anna Smith  \+34600000001/)
})

test('describe unwraps wrappers and marks media', () => {
  assert.deepEqual(wa.describe({ ephemeralMessage: { message: { viewOnceMessage: { message: { imageMessage: { caption: 'cap' } } } } } }), { kind: 'image', text: 'cap' })
  assert.deepEqual(wa.describe({ documentWithCaptionMessage: { message: { documentMessage: { fileName: 'a.pdf', caption: 'c' } } } }), { kind: 'document a.pdf', text: 'c' })
  assert.deepEqual(wa.describe({ audioMessage: { ptt: true } }), { kind: 'voice', text: null })
  assert.deepEqual(wa.describe({ senderKeyDistributionMessage: {}, conversation: 'x' }), { kind: 'text', text: 'x' })
  assert.equal(wa.describe({ senderKeyDistributionMessage: {}, messageContextInfo: {} }), null)
  assert.deepEqual(wa.describe({ somethingNew: {} }), { kind: 'other', text: null })
  assert.deepEqual(wa.describe({ pollCreationMessageV3: { name: 'Q', options: [{ optionName: 'a' }] } }), { kind: 'poll', text: 'Q\n- a' })
})

test('edit, revoke, delete and chat delete', () => {
  const { db } = store()
  wa.applyEvents(db, { 'messages.update': [{ key: { remoteJid: DM, id: 'X0' }, update: { message: { editedMessage: { message: { conversation: 'ghost' } } } } }] })
  assert.equal(rows(db, 'SELECT * FROM messages').length, 0)
  wa.applyEvents(db, {
    'messages.upsert': { type: 'notify', messages: [1, 2, 3, 4].map(i => msg(DM, `M${i}`, { conversation: `old text ${i}` })) },
  })
  wa.applyEvents(db, {
    'messages.update': [
      { key: { remoteJid: DM, id: 'M1' }, update: { message: { editedMessage: { message: { conversation: 'new words' } } } } },
      { key: { remoteJid: DM, id: 'M2' }, update: { message: null, messageStubType: 1 } },
    ],
  })
  assert.deepEqual(texts(db), ['M1:text:new words', 'M2:deleted:null', 'M3:text:old text 3', 'M4:text:old text 4'])
  assert.equal(wa.searchLines(db, 'old text 1', {}).at(-1), 'no messages')
  assert.equal(wa.searchLines(db, 'text 2', {}).at(-1), 'no messages')
  assert.match(wa.searchLines(db, 'new words', {})[0], /#M1 /)
  wa.applyEvents(db, { 'messages.delete': { keys: [{ remoteJid: DM, id: 'M3' }] } })
  assert.deepEqual(texts(db), ['M1:text:new words', 'M2:deleted:null', 'M4:text:old text 4'])
  wa.applyEvents(db, { 'messages.delete': { jid: DM, all: true } })
  assert.equal(rows(db, 'SELECT * FROM messages').length, 0)
  wa.applyEvents(db, { 'messages.upsert': { type: 'append', messages: [msg(GROUP, 'G1', { conversation: 'x' })] } })
  wa.applyEvents(db, { 'chats.delete': [GROUP] })
  assert.equal(rows(db, 'SELECT * FROM messages').length, 0)
  assert.deepEqual(rows(db, 'SELECT jid FROM chats').map((r: any) => r.jid), [DM])
})

test('an expired disappearing message is removed when the store opens', () => {
  const { p, db } = store()
  const old = Math.floor(Date.now() / 1000) - 1000
  wa.applyEvents(db, {
    'messages.upsert': {
      type: 'notify',
      messages: [
        msg(DM, 'E1', { ephemeralMessage: { message: { extendedTextMessage: { text: 'gone', contextInfo: { expiration: 60 } } } } }, { ts: old }),
        msg(DM, 'E2', { conversation: 'stays' }, { ts: old }),
      ],
    },
  })
  assert.equal(rows(db, 'SELECT * FROM messages').length, 2)
  db.close()
  assert.deepEqual(texts(wa.openStore(p.db)), ['E2:text:stays'])
})

test('a LID pair that comes after its messages moves them to the phone number', () => {
  const { db } = store()
  wa.applyEvents(db, {
    'messages.upsert': { type: 'notify', messages: [msg(LID, 'L1', { conversation: 'from lid' }, { pushName: 'Bob' })] },
    'chats.upsert': [{ id: DM, name: null }],
  })
  wa.applyEvents(db, { 'messages.upsert': { type: 'notify', messages: [msg(DM, 'L2', { conversation: 'from pn' })] } })
  assert.deepEqual(rows(db, 'SELECT DISTINCT chat FROM messages ORDER BY chat').map((r: any) => r.chat), [DM, LID])
  wa.applyEvents(db, { 'lid-mapping.update': { lid: LID, pn: DM } })
  assert.deepEqual(rows(db, 'SELECT chat, sender FROM messages ORDER BY id').map((r: any) => `${r.chat} ${r.sender}`), [`${DM} ${DM}`, `${DM} ${DM}`])
  assert.deepEqual(rows(db, 'SELECT jid FROM chats').map((r: any) => r.jid), [DM])
  assert.equal(wa.resolveChat(db, 'bob').jid, DM)
  assert.equal(wa.resolveChat(db, LID).jid, DM)
  assert.equal(wa.resolveChat(db, '+34 600 000 001').jid, DM)
  assert.equal(wa.resolveChat(db, '34600000002').phone, '34600000002')
})

test('the search query is literal text, and control characters are removed', () => {
  const { db } = store()
  wa.applyEvents(db, {
    'messages.upsert': {
      type: 'notify',
      messages: [
        msg(DM, 'Q1', { conversation: 'say "hi" OR not' }),
        msg(DM, 'Q2', { conversation: 'invoice‮\u0007 total\nline two' }),
      ],
    },
  })
  assert.match(wa.searchLines(db, '"hi" OR', {})[0], /#Q1 /)
  assert.match(wa.searchLines(db, 'invo*', {}).at(-1)!, /no messages|#Q2/)
  assert.match(wa.searchLines(db, 'invo', {})[0], /#Q2 .*: invoice total ⏎ line two$/)
  assert.deepEqual(wa.searchLines(db, '"*"', {}), ['no messages'])
  assert.equal(wa.oneLine('a\u001b[31mb\r\nc⁦'), 'a[31mb ⏎ c')
  assert.equal(wa.clean('a\u200bb\u200ec\ufeff\u206ad\u061c'), 'abcd')
})

test('search filters by chat and date, and context shows the neighbours', () => {
  const { db } = store()
  const day = (d: string) => new Date(`${d}T12:00:00`).getTime() / 1000
  wa.applyEvents(db, {
    'messages.upsert': {
      type: 'notify',
      messages: [
        msg(DM, 'D1', { conversation: 'one' }, { ts: day('2026-01-01') }),
        msg(DM, 'D2', { conversation: 'two' }, { ts: day('2026-01-02') }),
        msg(DM, 'D3', { conversation: 'three' }, { ts: day('2026-01-03'), fromMe: true }),
        msg(GROUP, 'D4', { conversation: 'four' }, { ts: day('2026-01-02'), participant: DM }),
      ],
    },
  })
  const s = wa.searchLines(db, '', { chat: [DM], since: '2026-01-02', before: '2026-01-03' })
  assert.equal(s.length, 2)
  assert.match(s[0], /^chat: .*\(\+34600000001, 34600000001@s.whatsapp.net\), 3 stored messages since 2026-01-01/)
  assert.match(s[1], /^#D2 2026-01-02 12:00 \+34600000001: two$/)
  const c = wa.contextLines(db, 'D2', { around: '1' })
  assert.deepEqual(c.slice(1).map(l => l.slice(0, 5)), ['  #D1', '> #D2', '  #D3'])
  assert.match(c[3], /me: three$/)
  assert.throws(() => wa.searchLines(db, '', { since: 'yesterday' }), /bad date/)
})

test('drafts do not change, and an ambiguous chat stops the draft', async () => {
  const { db } = store()
  wa.applyEvents(db, { 'chats.upsert': [{ id: GROUP, name: 'Team A' }, { id: '120363000000000002@g.us', name: 'Team B' }] })
  await assert.rejects(wa.makeDraft(db, 'team', 'hi', null), /more than one chat matches "team"/)
  await assert.rejects(wa.makeDraft(db, '34600000009', 'hi', null), /cannot ask WhatsApp now/)
  const lines = await wa.makeDraft(db, 'Team A', 'hi\nthere', null)
  assert.deepEqual(lines, ['draft 1: draft', `to: Team A (${GROUP})`, '----- text -----', 'hi', 'there', '----- end -----'])
  assert.throws(() => db.prepare('UPDATE drafts SET text = ? WHERE n = 1').run('changed'), /a draft does not change/)
  assert.throws(() => wa.checkDraftText('a\u0007b'), /control characters/)
  for (const c of ['\u200b', '\u200f', '\u061c', '\u2060', '\u206a', '\ufeff'])
    assert.throws(() => wa.checkDraftText(`a${c}b`), /control characters/)
  assert.equal(wa.checkDraftText('👨\u200d👩'), '👨\u200d👩')
  assert.throws(() => wa.checkDraftText(' \n'), /empty/)
  assert.equal(wa.checkDraftText('a\r\nb\n\n'), 'a\nb')
})

test('a draft for a new phone number asks WhatsApp and warns', async () => {
  const { db } = store()
  const conn = { sock: { onWhatsApp: async (n: string) => (n === '34600000009' ? [{ jid: '34600000009@s.whatsapp.net', exists: true }] : []) } }
  await assert.rejects(wa.makeDraft(db, '34600000008', 'hi', conn), /has no WhatsApp account/)
  const lines = await wa.makeDraft(db, '+34 600 000 009', 'hi', conn)
  assert.equal(lines[1], 'to: +34600000009 (+34600000009, 34600000009@s.whatsapp.net)')
  assert.match(lines[2], /^new chat, no history/)
})

let ids = 0

function fakeConn(o: { ack?: string | null, throwSend?: boolean, echo?: (m: any) => void } = {}) {
  const ws = new EventEmitter()
  const calls: any[] = []
  const ack = o.ack === undefined ? 'ok' : o.ack
  const sock = {
    user: { id: '34600000000:5@s.whatsapp.net' },
    ws,
    end() {},
    async sendMessage(jid: string, content: any, opts: any) {
      calls.push({ jid, content, opts })
      if (o.throwSend) throw new Error('socket closed')
      const m = { key: { remoteJid: jid, id: opts.messageId, fromMe: true }, messageTimestamp: 1_700_000_100, message: { conversation: content.text } }
      o.echo?.(m)
      if (ack) setTimeout(() => ws.emit('CB:ack,class:message', { attrs: ack === 'ok' ? { id: opts.messageId } : { id: opts.messageId, error: ack } }), 5)
      return m
    },
  }
  const B = { generateMessageIDV2: () => `3EB0TEST${++ids}` }
  return { sock, B, calls, state: { pending: true, pendingAt: 0, lastHistory: 0, closed: null, error: null } }
}

async function draftIn(db: any, text = 'hello') {
  wa.applyEvents(db, { 'chats.upsert': [{ id: DM, name: 'Anna' }] })
  const lines = await wa.makeDraft(db, 'Anna', text, null)
  return Number(/^draft (\d+)/.exec(lines[0])![1])
}

const draft = (db: any, n: number) => db.prepare('SELECT * FROM drafts WHERE n = ?').get(n)

test('send: the socket gets the stored JID, the text and the stored ID; a second send is refused', async () => {
  const { p, db } = store()
  const n = await draftIn(db, 'line 1\nline 2')
  const conn = fakeConn({ echo: m => wa.applyEvents(db, { 'messages.upsert': { type: 'append', messages: [m] } }) })
  const lines = await wa.sendCommand(p, db, n, async () => conn, 1000)
  assert.match(lines[0], /^sync: complete\./)
  assert.equal(lines[1], `draft ${n}: sent`)
  assert.equal(conn.calls.length, 1)
  const d = draft(db, n)
  assert.deepEqual(conn.calls[0], { jid: DM, content: { text: 'line 1\nline 2' }, opts: { messageId: d.message_id } })
  assert.equal(rows(db, 'SELECT * FROM messages WHERE id = ?', d.message_id).length, 1)
  assert.equal(rows(db, `SELECT name FROM sqlite_master WHERE name = 'sent'`).length, 0)
  await assert.rejects(wa.sendCommand(p, db, n, async () => fakeConn(), 1000), /has the state sent/)
})

test('send: no acknowledgement gives unknown, and a later receipt gives sent', async () => {
  const { p, db } = store()
  const n = await draftIn(db)
  const lines = await wa.sendCommand(p, db, n, async () => fakeConn({ ack: null }), 100)
  assert.equal(lines[1], `draft ${n}: unknown (no server acknowledgement in 0.1 s)`)
  await assert.rejects(wa.sendCommand(p, db, n, async () => fakeConn(), 100), /has the state unknown/)
  const id = draft(db, n).message_id
  wa.applyEvents(db, { 'messages.update': [{ key: { remoteJid: DM, id, fromMe: true }, update: { status: 3 } }] })
  assert.equal(draft(db, n).state, 'sent')
})

test('send: an error acknowledgement gives failed, and an exception gives unknown', async () => {
  const { p, db } = store()
  const a = await draftIn(db)
  assert.equal((await wa.sendCommand(p, db, a, async () => fakeConn({ ack: '463' }), 1000))[1], `draft ${a}: failed (WhatsApp refused the message: error 463)`)
  const b = await draftIn(db)
  assert.equal((await wa.sendCommand(p, db, b, async () => fakeConn({ throwSend: true }), 1000))[1], `draft ${b}: unknown (socket closed)`)
})

test('send: an error after sendMessage gives unknown, and the ack listener is removed', async () => {
  const { p, db } = store()
  const n = await draftIn(db)
  const conn = fakeConn()
  const send = conn.sock.sendMessage
  conn.sock.sendMessage = async (...a: any[]) => {
    await send(...a)
    return { get message() { throw new Error('disk full') } }
  }
  await assert.rejects(wa.sendCommand(p, db, n, async () => conn, 1000), /draft \d+: the send state is unknown \(disk full\)/)
  assert.equal(draft(db, n).state, 'unknown')
  assert.equal(conn.sock.ws.listenerCount('CB:ack,class:message'), 0)
})

test('send: a connection error keeps the draft, and a draft left in sending becomes unknown', async () => {
  const { p, db } = store()
  const a = await draftIn(db)
  await assert.rejects(wa.sendCommand(p, db, a, async () => { throw new Error('no network') }, 100), /no network/)
  assert.equal(draft(db, a).state, 'draft')
  db.prepare(`UPDATE drafts SET state = 'sending', message_id = 'X' WHERE n = ?`).run(a)
  const b = await draftIn(db)
  await wa.sendCommand(p, db, b, async () => fakeConn(), 1000)
  assert.equal(draft(db, a).state, 'unknown')
  assert.deepEqual(wa.draftsLines(db), [`#${a} unknown ${wa.fmtDate(draft(db, a).created_ts)} to Anna: hello`])
})

test('withSync: no link gives a failed sync, and the command still reads the store', async () => {
  const { p, db } = store()
  const s = await wa.withSync(p, db, false, async conn => conn, async () => { throw new wa.NeedLink('not linked') })
  assert.deepEqual(s, { status: 'failed (not linked)', needLink: true, result: null })
  const lock = wa.takeLock(p.lock, 0)!
  assert.equal((await wa.withSync(p, db, false, undefined, async () => fakeConn())).status, 'skipped (another call holds the lock)')
  wa.releaseLock(lock)
  assert.equal((await wa.withSync(p, db, true)).status, 'off (--offline)')
})

test('waitSync: the time limit gives an incomplete sync', async () => {
  assert.equal(await wa.waitSync({ pending: false, closed: null, error: null }, 200), '0.2 s limit')
  assert.equal(await wa.waitSync({ pending: false, closed: 440, error: null }, 200), 'connection replaced by another client with the same credentials (440)')
})

test('clientVersion: a failed fetch of the first source gives the version of the second source, not the library version', async () => {
  const library = [2, 3000, 1]
  const failed = async () => ({ version: library, isLatest: false, error: Object.assign(new Error('fetch failed'), { cause: { code: 'ENOTFOUND' } }) })
  const ok = (version: number[]) => async () => ({ version, isLatest: true })
  let calls = 0
  const counted = async () => { calls++; return { version: [2, 3000, 2], isLatest: true } }
  assert.deepEqual(await wa.clientVersion({ fetchLatestWaWebVersion: ok([2, 3000, 3]), fetchLatestBaileysVersion: counted }, 50), [2, 3000, 3])
  assert.equal(calls, 0)
  assert.deepEqual(await wa.clientVersion({ fetchLatestWaWebVersion: failed, fetchLatestBaileysVersion: ok([2, 3000, 2]) }, 50), [2, 3000, 2])
  const slow = () => new Promise(() => {})
  assert.deepEqual(await wa.clientVersion({ fetchLatestWaWebVersion: slow, fetchLatestBaileysVersion: ok([2, 3000, 2]) }, 50), [2, 3000, 2])
  await assert.rejects(wa.clientVersion({ fetchLatestWaWebVersion: failed, fetchLatestBaileysVersion: failed }, 50),
    /cannot get the WhatsApp Web version from web\.whatsapp\.com or raw\.githubusercontent\.com \(fetch failed: ENOTFOUND\)/)
  await assert.rejects(wa.clientVersion({ fetchLatestWaWebVersion: failed, fetchLatestBaileysVersion: slow }, 50), /\(no answer in 0\.05 s\)/)
})

test('history chunks: count the chunks, and stop in the event of the last started chunk', () => {
  const { db } = store()
  const h = { started: 0, emitted: 0, stored: 0, stopAfterChunk: false, stopped: false }
  const buffered: any[] = []
  let stops = 0
  const ev: any = { emit: (event: string, data: any) => buffered.push([event, data]) }
  wa.trackHistory(ev, h, () => stops++)
  ev.emit('creds.update', { processedHistoryMessages: [{}] })
  ev.emit('creds.update', { me: {} })
  assert.deepEqual([h.started, h.emitted], [1, 0])
  ev.emit('messaging-history.set', { messages: [msg(DM, 'H1', { conversation: 'old' })] })
  ev.emit('creds.update', { processedHistoryMessages: [{}, {}] })
  assert.deepEqual([h.started, h.emitted, h.stored], [2, 1, 0])
  wa.applyEvents(db, { 'messaging-history.set': buffered[2][1] }, { history: h })
  assert.deepEqual([h.started, h.stored], [2, 1])
  h.stopAfterChunk = true
  ev.emit('creds.update', { processedHistoryMessages: [{}, {}, {}] })
  ev.emit('messaging-history.set', { messages: [] })
  assert.equal(stops, 0)
  ev.emit('messaging-history.set', { messages: [] })
  assert.deepEqual([stops, h.stopped], [1, true])
  ev.emit('messaging-history.set', { messages: [] })
  assert.equal(stops, 1)
  assert.equal(buffered.length, 8)
})

test('history chunks: the full creds at a connect are not a chunk', () => {
  const h = { started: 0, emitted: 0, stored: 0, stopAfterChunk: false, stopped: false }
  const ev: any = { emit: () => {} }
  wa.trackHistory(ev, h, () => {})
  ev.emit('creds.update', { me: { id: '34600000000:5@s.whatsapp.net' }, processedHistoryMessages: [{}] })
  assert.equal(h.started, 0)
  ev.emit('creds.update', { processedHistoryMessages: [{}, {}] })
  assert.equal(h.started, 1)
})

test('history chunks with the real Baileys event buffer: a buffered chunk is stored at the flush', async () => {
  const B: any = await import('@whiskeysockets/baileys')
  const { db } = store()
  const silent: any = { level: 'silent', child: () => silent, trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {} }
  const ev = B.makeEventBuffer(silent)
  const h = { started: 0, emitted: 0, stored: 0 }
  wa.trackHistory(ev, h, () => {})
  ev.process((events: any) => wa.applyEvents(db, events, { history: h }))
  const chunk = (id: string) => ({ chats: [], contacts: [], messages: [msg(DM, id, { conversation: id })], syncType: 2 })
  ev.buffer()
  ev.emit('creds.update', { processedHistoryMessages: [{}] })
  ev.emit('messaging-history.set', chunk('H1'))
  ev.emit('creds.update', { processedHistoryMessages: [{}, {}] })
  assert.deepEqual([h.started, h.emitted, h.stored], [2, 1, 0])
  assert.deepEqual(texts(db), [])
  ev.flush()
  assert.deepEqual([h.stored, texts(db)], [1, ['H1:text:H1']])
  ev.emit('messaging-history.set', chunk('H2'))
  assert.deepEqual([h.stored, texts(db)], [2, ['H1:text:H1', 'H2:text:H2']])
})

test('waitSync: no complete sync while a history chunk is not stored', async () => {
  const state: any = { pending: true, pendingAt: 0, lastHistory: 0, closed: null, error: null, history: { started: 1, stored: 0 } }
  assert.equal(await wa.waitSync(state, 300), '0.3 s limit')
  state.history.stored = 1
  assert.equal(await wa.waitSync(state, 300), null)
})

test('withSync: the Baileys event buffer is flushed before the socket closes', async () => {
  const { p, db } = store()
  const calls: string[] = []
  const conn: any = fakeConn()
  conn.sock.ev = { flush: () => calls.push('flush') }
  conn.sock.end = () => calls.push('end')
  await wa.withSync(p, db, false, undefined, async () => conn)
  assert.deepEqual(calls, ['flush', 'end'])
})

test('withSync: the socket closes after the command is done', async () => {
  const { p, db } = store()
  const calls: string[] = []
  const conn: any = fakeConn()
  conn.sock.end = () => calls.push('end')
  await wa.withSync(p, db, false, async () => {
    await new Promise(r => setTimeout(r, 50))
    calls.push('work')
  }, async () => conn)
  assert.deepEqual(calls, ['work', 'end'])
})

test('withSync: the close waits for the history chunk that downloads, and stops in its event', async () => {
  const { p, db } = store()
  const calls: string[] = []
  const conn: any = fakeConn()
  const ev: any = { emit: () => calls.push('emit'), flush: () => calls.push('flush') }
  conn.sock.ev = ev
  conn.sock.end = () => calls.push('end')
  conn.state.history = { started: 0, emitted: 0, stored: 0, stopAfterChunk: false, stopped: false }
  wa.trackHistory(ev, conn.state.history, () => calls.push('stop'))
  const t = Date.now()
  await wa.withSync(p, db, false, async () => {
    ev.emit('creds.update', { processedHistoryMessages: [{}] })
    setTimeout(() => ev.emit('messaging-history.set', { messages: [] }), 300)
  }, async () => conn)
  assert.ok(Date.now() - t >= 300)
  assert.deepEqual(calls, ['emit', 'emit', 'stop', 'flush', 'end'])
})

const upsert = (...messages: any[]) => ({ type: 'append', messages })

test('messages: stop in the event of a message, not of a protocol message, not of a message with no content and not while a history chunk downloads', () => {
  const h: any = { started: 0, emitted: 0, stored: 0, stopAfterChunk: false, stopAfterMessage: false, lastMessage: 0, stopped: false }
  const calls: string[] = []
  const ev: any = { emit: (event: string) => calls.push(event) }
  const ws = new EventEmitter()
  wa.trackHistory(ev, h, () => calls.push('stop'), ws)
  ws.emit('CB:message', { attrs: {} })
  assert.ok(h.lastMessage > 0)
  h.lastMessage = 0
  ev.emit('messages.upsert', upsert(msg(DM, 'M1', { conversation: 'one' })))
  assert.ok(h.lastMessage > 0)
  assert.deepEqual(calls, ['messages.upsert'])
  h.stopAfterMessage = true
  ev.emit('messages.upsert', upsert(msg(DM, 'P1', { protocolMessage: { type: 0 } })))
  ev.emit('messages.upsert', upsert(msg(DM, 'P2', { ephemeralMessage: { message: { protocolMessage: { historySyncNotification: {} } } } })))
  ev.emit('messages.upsert', upsert(msg(DM, 'S1', undefined)))
  ev.emit('messages.upsert', upsert())
  ev.emit('creds.update', { processedHistoryMessages: [{}] })
  ev.emit('messages.upsert', upsert(msg(DM, 'M2', { conversation: 'two' })))
  assert.equal(h.stopped, false)
  ev.emit('messaging-history.set', { messages: [] })
  ev.emit('messages.upsert', upsert(msg(DM, 'M3', { conversation: 'three' })))
  assert.deepEqual(calls.slice(-2), ['messages.upsert', 'stop'])
  ev.emit('messages.upsert', upsert(msg(DM, 'M4', { conversation: 'four' })))
  assert.equal(calls.filter(c => c === 'stop').length, 1)
})

test('messages with the real Baileys event buffer: the message of the stop event is in the store before the socket ends', async () => {
  const B: any = await import('@whiskeysockets/baileys')
  const { db } = store()
  const silent: any = { level: 'silent', child: () => silent, trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {} }
  const ev = B.makeEventBuffer(silent)
  const h: any = { started: 0, emitted: 0, stored: 0, stopAfterChunk: false, stopAfterMessage: false, lastMessage: 0, stopped: false }
  let atEnd: string[] | null = null
  wa.trackHistory(ev, h, () => {
    ev.flush()
    atEnd = texts(db)
    ev.destroy()
  })
  ev.process((events: any) => wa.applyEvents(db, events, { history: h }))
  const upsertMessage = ev.createBufferedFunction(async (m: any) => { ev.emit('messages.upsert', upsert(m)) })
  ev.buffer()
  await upsertMessage(msg(DM, 'M1', { conversation: 'one' }))
  assert.deepEqual(texts(db), [])
  h.stopAfterMessage = true
  await upsertMessage(msg(DM, 'M2', { conversation: 'two' }))
  assert.deepEqual(atEnd, ['M1:text:one', 'M2:text:two'])
})

test('withSync: the close waits for the event of a message when a message came in the last 2 s, and stops in it', async () => {
  const { p, db } = store()
  const calls: string[] = []
  const conn: any = fakeConn()
  const ev: any = { emit: () => calls.push('emit'), flush: () => calls.push('flush') }
  conn.sock.ev = ev
  conn.sock.end = () => calls.push('end')
  conn.state.history = { started: 0, emitted: 0, stored: 0, stopAfterChunk: false, stopAfterMessage: false, lastMessage: 0, stopped: false }
  wa.trackHistory(ev, conn.state.history, () => calls.push('stop'))
  const t = Date.now()
  await wa.withSync(p, db, false, async () => {
    ev.emit('messages.upsert', upsert(msg(DM, 'M1', { conversation: 'one' })))
    setTimeout(() => ev.emit('messages.upsert', upsert(msg(DM, 'M2', { conversation: 'two' }))), 300)
  }, async () => conn)
  assert.ok(Date.now() - t >= 300)
  assert.deepEqual(calls, ['emit', 'emit', 'stop', 'flush', 'end'])
})

test('withSync: the close does not wait when no message came in the last 2 s, and waits at most 2 s for a message', async () => {
  const { p, db } = store()
  const conn: any = fakeConn()
  const ev: any = { emit: () => {}, flush: () => {} }
  conn.sock.ev = ev
  conn.state.history = { started: 0, emitted: 0, stored: 0, stopAfterChunk: false, stopAfterMessage: false, lastMessage: 0, stopped: false }
  wa.trackHistory(ev, conn.state.history, () => {})
  let t = Date.now()
  await wa.withSync(p, db, false, undefined, async () => conn)
  assert.ok(Date.now() - t < 1000)
  t = Date.now()
  await wa.withSync(p, db, false, async () => { ev.emit('messages.upsert', upsert(msg(DM, 'M1', { conversation: 'one' }))) }, async () => conn)
  const waited = Date.now() - t
  assert.ok(waited >= 1900 && waited < 3000, `waited ${waited} ms`)
  assert.equal(conn.state.history.stopped, false)
})

function child(code: string) {
  const c = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  c.stdout.on('data', d => { out += d })
  c.stderr.on('data', d => { out += d })
  const done = new Promise<string>(resolve => c.on('close', () => resolve(out)))
  const line = (s: string) => new Promise<void>(resolve => { const t = setInterval(() => { if (out.includes(s)) { clearInterval(t); resolve() } }, 20) })
  return { c, done, line }
}

test('the lock: a second holder waits, and the lock goes when its process is killed', async () => {
  const { p } = store()
  const h = child(`import * as wa from ${JSON.stringify(WA)}; globalThis.lock = wa.takeLock(${JSON.stringify(p.lock)}, 0); console.log(globalThis.lock ? 'locked' : 'not locked'); setTimeout(() => {}, 60000)`)
  await h.line('locked')
  assert.equal(wa.takeLock(p.lock, 0), null)
  h.c.kill('SIGKILL')
  await h.done
  const lock = wa.takeLock(p.lock, 0)
  assert.ok(lock)
  wa.releaseLock(lock)
})

test('two send processes at the same time send one message', async () => {
  const { p, db } = store()
  const n = await draftIn(db)
  db.close()
  const code = `
    import { EventEmitter } from 'node:events'
    import * as wa from ${JSON.stringify(WA)}
    const p = wa.paths(${JSON.stringify(p.dir)})
    const db = wa.openStore(p.db)
    const ws = new EventEmitter()
    const sock = { user: {}, ws, end() {}, async sendMessage(jid, c, o) {
      console.log('CALLED'); await new Promise(r => setTimeout(r, 300))
      setTimeout(() => ws.emit('CB:ack,class:message', { attrs: { id: o.messageId } }), 5)
      return { key: { remoteJid: jid, id: o.messageId, fromMe: true }, message: { conversation: c.text } } } }
    const B = { generateMessageIDV2: () => 'ID' + process.pid }
    try { console.log((await wa.sendCommand(p, db, ${n}, async () => ({ sock, B, state: { pending: true, pendingAt: 0, lastHistory: 0 } }), 1000)).join('|')) }
    catch (e) { console.log('ERROR ' + e.message) }`
  const outs = await Promise.all([child(code).done, child(code).done])
  assert.equal(outs.join('').split('CALLED').length - 1, 1, outs.join('\n'))
  assert.equal(outs.filter(o => o.includes(`draft ${n}: sent`)).length, 1)
  assert.equal(outs.filter(o => o.includes('has the state sent')).length, 1)
})

test('connect: the socket options give Baileys no message to send again', () => {
  const src = fs.readFileSync(WA, 'utf8')
  const options = /makeWASocket\(\{([\s\S]*?)\n    \}\)/.exec(src)![1]
  assert.match(options, /shouldIgnoreJid/)
  assert.doesNotMatch(options, /getMessage/)
})

test('connect: libsignal prints no session record', async () => {
  const { p } = store()
  const h = child(`import { createRequire } from 'node:module'; import * as wa from ${JSON.stringify(WA)}
    await wa.connect(wa.paths(${JSON.stringify(p.dir)}), null).catch(e => console.log(e.constructor.name))
    const { SessionRecord } = createRequire(${JSON.stringify(WA)})('libsignal')
    const record = new SessionRecord(), session = { indexInfo: { closed: -1 }, currentRatchet: { ephemeralKeyPair: { privKey: Buffer.from('PRIVATE') } } }
    record.closeSession(session); record.closeSession(session); record.openSession(session); record.openSession(session)
    console.error('END')`)
  const out = await h.done
  assert.match(out, /NeedLink\n/)
  assert.match(out, /END\n/)
  assert.doesNotMatch(out, /session|privKey/i)
})

test('link: the QR code is a block of half blocks with fixed colors', async () => {
  const render = await wa.qrRenderer()
  const data = `2@${'A'.repeat(88)},${'B'.repeat(44)},${'C'.repeat(44)},${'D'.repeat(44)},1`
  const lines = render(data).split('\n')
  const cells = lines.map(line => {
    const m = /^\x1b\[38;5;231;48;5;16m([█▀▄ ]+)\x1b\[0m$/.exec(line)
    assert.ok(m, JSON.stringify(line))
    return m[1]
  })
  const modules = cells[0].length - 2
  assert.ok(modules >= 21 && modules % 4 === 1, `${modules} modules`)
  assert.ok(cells.every(c => c.length === modules + 2))
  assert.equal(cells.length, (modules + 1) / 2 + 1)
  assert.notEqual(render(data), render(`${data}2`))
})

test('link: a bad --phone is an error', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-test-'))
  const r = spawnSync(process.execPath, [WA, 'link', '--phone', 'abc'], { env: { ...process.env, HOME: home }, encoding: 'utf8' })
  assert.equal(r.status, 1)
  assert.match(r.stderr, /^error: --phone needs the phone number/)
})

test('read CHAT prints the newest messages of one chat', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-test-'))
  const p = wa.paths(path.join(home, '.local/state/whatsapp'))
  wa.prepareState(p)
  const db = wa.openStore(p.db)
  wa.applyEvents(db, {
    'messages.upsert': {
      type: 'notify',
      messages: [
        msg(DM, 'R1', { conversation: 'first' }, { ts: 1_700_000_000 }),
        msg(DM, 'R2', { conversation: 'second' }, { ts: 1_700_000_100 }),
        msg(GROUP, 'R3', { conversation: 'other chat' }, { ts: 1_700_000_200, participant: DM }),
      ],
    },
  })
  db.close()
  const run = (...a: string[]) => spawnSync(process.execPath, [WA, ...a], { env: { ...process.env, HOME: home }, encoding: 'utf8' })
  const r = run('read', DM, '--offline')
  const lines = r.stdout.trim().split('\n')
  assert.match(lines[1], /^chat: /)
  assert.deepEqual(lines.slice(2).map(l => l.split(' ')[0]), ['#R2', '#R1'])
  assert.deepEqual(run('read', '+34 600 000 001', '--offline').stdout, r.stdout)
  assert.equal(run('read', '--offline').status, 1)
  assert.equal(run('read', DM, '--chat', DM, '--offline').status, 1)
})

const audio = (o: any = {}) => ({
  audioMessage: {
    ptt: true, mimetype: 'audio/ogg; codecs=opus', seconds: 12, mediaKey: Buffer.alloc(32, 1),
    fileSha256: Buffer.alloc(32, 2), directPath: '/v/t62/abc', url: 'https://other.example/x', ...o,
  },
})

test('media data is stored only for a voice or audio message that the script can download, and goes with the message', () => {
  const { p, db } = store()
  const old = Math.floor(Date.now() / 1000) - 1000
  wa.applyEvents(db, {
    'messages.upsert': {
      type: 'notify',
      messages: [
        msg(LID, 'V1', audio()),
        msg(DM, 'V2', audio({ ptt: false, mimetype: 'audio/mpeg' })),
        msg(DM, 'V3', audio()),
        msg(DM, 'V4', audio()),
        msg(DM, 'V5', { ephemeralMessage: { message: audio({ contextInfo: { expiration: 60 } }) } }, { ts: old }),
        msg(DM, 'N1', audio({ viewOnce: true })),
        msg(DM, 'N2', { viewOnceMessageV2Extension: { message: audio() } }),
        msg(DM, 'N3', audio({ directPath: '@other.example/x' })),
        msg(DM, 'N4', audio({ directPath: undefined })),
        msg(DM, 'N5', audio({ mediaKey: undefined })),
        msg(DM, 'N6', audio({ fileSha256: undefined })),
        msg(DM, 'N7', { imageMessage: { mediaKey: Buffer.alloc(32, 1), fileSha256: Buffer.alloc(32, 2), directPath: '/v/t62/abc' } }),
      ],
    },
  })
  const stored = (d: any = db) => rows(d, 'SELECT m.id FROM media x JOIN messages m ON m.rid = x.rid ORDER BY m.id').map((r: any) => r.id)
  assert.deepEqual(stored(), ['V1', 'V2', 'V3', 'V4', 'V5'])
  assert.deepEqual({ ...rows(db, `SELECT x.* FROM media x JOIN messages m ON m.rid = x.rid WHERE m.id = 'V1'`)[0], rid: 0 },
    { rid: 0, mime: 'audio/ogg; codecs=opus', seconds: 12, sha256: new Uint8Array(32).fill(2), key: new Uint8Array(32).fill(1), path: '/v/t62/abc' })
  wa.applyEvents(db, {
    'lid-mapping.update': { lid: LID, pn: DM },
    'messages.update': [{ key: { remoteJid: DM, id: 'V3' }, update: { message: null, messageStubType: 1 } }],
    'messages.delete': { keys: [{ remoteJid: DM, id: 'V4' }] },
  })
  assert.deepEqual(stored(), ['V1', 'V2', 'V5'])
  wa.applyEvents(db, { 'messages.upsert': { type: 'append', messages: [msg(DM, 'V3', audio()), msg(DM, 'V2', audio({ directPath: '/new' }))] } })
  assert.deepEqual(stored(), ['V1', 'V2', 'V5'])
  assert.equal(rows(db, `SELECT x.path FROM media x JOIN messages m ON m.rid = x.rid WHERE m.id = 'V2'`)[0].path, '/v/t62/abc')
  db.close()
  assert.deepEqual(stored(wa.openStore(p.db)), ['V1', 'V2'])
})

test('media: a repeated event gives the media data to a message that is in the store without it, only from the same sender', () => {
  const { db } = store()
  const other = '34600000002@s.whatsapp.net'
  const first = [msg(DM, 'V1', audio()), msg(GROUP, 'G1', audio(), { participant: DM })]
  wa.applyEvents(db, { 'messages.upsert': { type: 'notify', messages: first } })
  db.exec('DELETE FROM media')
  wa.applyEvents(db, {
    'messages.upsert': {
      type: 'notify',
      messages: [msg(GROUP, 'G1', audio({ directPath: '/other' }), { participant: other }), msg(DM, 'V1', audio({ directPath: '/other' }), { fromMe: true })],
    },
  })
  assert.equal(rows(db, 'SELECT * FROM media').length, 0)
  wa.applyEvents(db, { 'messaging-history.set': { messages: first } })
  assert.deepEqual(rows(db, 'SELECT path FROM media').map((r: any) => r.path), ['/v/t62/abc', '/v/t62/abc'])
})

test('media writes the audio file of each voice or audio message, and gives the cause for each other ID', async () => {
  const { db } = store()
  const data = Buffer.from('audio data')
  const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest()
  wa.applyEvents(db, {
    'messages.upsert': {
      type: 'notify',
      messages: [
        msg(DM, 'V1', audio({ fileSha256: sha(data) })),
        msg(DM, 'V2', audio({ fileSha256: sha(data), ptt: false, mimetype: 'audio/mpeg', seconds: 0 })),
        msg(DM, 'V3', audio({ fileSha256: sha(data), mimetype: '../x' })),
        msg(DM, 'V9', audio({ fileSha256: sha(data), mimetype: 'constructor' })),
        msg(DM, 'VA', audio({ fileSha256: sha(data) })),
        msg(DM, 'VB', { ephemeralMessage: { message: audio({ fileSha256: sha(data), contextInfo: { expiration: 60 } }) } }, { ts: Math.floor(Date.now() / 1000) - 1000 }),
        msg(DM, 'VC', { ephemeralMessage: { message: audio({ fileSha256: sha(data), contextInfo: { expiration: 60 } }) } }, { ts: Math.floor(Date.now() / 1000) }),
        msg(DM, 'V4', audio()),
        msg(DM, 'V5', audio({ fileSha256: sha(data), directPath: '/gone' })),
        msg(DM, 'V6', audio({ fileSha256: sha(data), directPath: '/error' })),
        msg(DM, 'V7', audio({ fileSha256: sha(data), directPath: '/slow' })),
        msg(DM, '../V8', audio({ fileSha256: sha(data) })),
        msg(DM, 'N1', audio({ viewOnce: true })),
        msg(DM, 'T1', { documentMessage: { fileName: 'a‮.pdf' } }),
        msg(GROUP, 'G1', audio({ fileSha256: sha(data) }), { participant: DM }),
      ],
    },
  })
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-test-'))
  const dir = path.join(top, 'a', 'b')
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  fs.symlinkSync(path.join(top, 'target'), path.join(dir, 'VA.ogg'))
  const asked: string[] = []
  const download = async (x: any) => {
    asked.push(x.path)
    assert.deepEqual(x.key, new Uint8Array(32).fill(1))
    if (x.path === '/gone') throw Object.assign(new Error('HTTP 410'), { status: 410 })
    if (x.path === '/error') throw Object.assign(new Error('HTTP 500'), { status: 500 })
    if (x.path === '/slow') throw new TypeError('fetch failed', { cause: Object.assign(new Error('x'), { code: 'ENOTFOUND' }) })
    return data
  }
  const r = await wa.mediaLines(db, '+34 600 000 001', ['V1', 'V2', 'V3', 'V9', 'VA', 'VB', 'VC', 'V4', 'V5', 'V6', 'V7', '../V8', 'N1', 'T1', 'G1', 'X1'], dir, download)
  assert.deepEqual(r.lines, [
    `chat: +34600000001 (+34600000001, ${DM})`,
    `#V1 ${dir}/V1.ogg (12 s)`,
    `#V2 ${dir}/V2.mp3`,
    `#V3 ${dir}/V3 (12 s)`,
    `#V9 ${dir}/V9 (12 s)`,
    `#VA failed: EEXIST: file already exists, open '${dir}/VA.ogg'`,
    '#VB skipped: this chat has no message with this ID in the store',
    `#VC ${dir}/VC.ogg (12 s)`,
    '#V4 failed: the file does not agree with its hash',
    '#V5 failed: the WhatsApp server no longer has the file (HTTP 410)',
    '#V6 failed: HTTP 500',
    '#V7 failed: fetch failed: ENOTFOUND',
    '#../V8 skipped: the ID is not safe as a file name',
    '#N1 skipped: the store has no media data for this message',
    '#T1 skipped: not a voice or audio message (document a.pdf)',
    '#G1 skipped: this chat has no message with this ID in the store',
    '#X1 skipped: this chat has no message with this ID in the store',
  ])
  assert.equal(r.failed, true)
  assert.deepEqual(asked, [...Array(7).fill('/v/t62/abc'), '/gone', '/error', '/slow'])
  assert.deepEqual(fs.readdirSync(dir).sort(), ['V1.ogg', 'V2.mp3', 'V3', 'V9', 'VA.ogg', 'VC.ogg'])
  assert.equal(fs.existsSync(path.join(top, 'target')), false)
  assert.equal(fs.lstatSync(path.join(dir, 'VA.ogg')).isSymbolicLink(), true)
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700)
  for (const name of ['V1.ogg', 'V2.mp3', 'V3', 'V9', 'VC.ogg']) {
    assert.deepEqual(fs.readFileSync(path.join(dir, name)), data)
    assert.equal(fs.statSync(path.join(dir, name)).mode & 0o777, 0o600)
  }
  fs.writeFileSync(path.join(dir, 'V1.ogg'), 'changed')
  asked.length = 0
  const again = await wa.mediaLines(db, DM, ['V1'], dir, download)
  assert.deepEqual([again.lines[1], again.failed, asked], [`#V1 skipped: the file ${dir}/V1.ogg is there already`, false, []])
  assert.equal(fs.readFileSync(path.join(dir, 'V1.ogg'), 'utf8'), 'changed')
  const fresh = path.join(top, 'new')
  await wa.mediaLines(db, DM, ['X1'], fresh, download)
  assert.equal(fs.statSync(fresh).mode & 0o777, 0o700)
  await assert.rejects(wa.mediaLines(db, 'nobody', ['V1'], dir, download), /no chat in the store matches/)
})

test('media: the download asks the fixed host for the path with no redirect and a time limit, and decrypts the file as Baileys does', async () => {
  const B: any = await import('@whiskeysockets/baileys')
  const data = crypto.randomBytes(1000)
  const key = crypto.randomBytes(32)
  const keys = await B.getMediaKeys(key, 'audio')
  const cipher = crypto.createCipheriv('aes-256-cbc', keys.cipherKey, keys.iv)
  const enc = Buffer.concat([cipher.update(data), cipher.final()])
  const mac = crypto.createHmac('sha256', keys.macKey).update(keys.iv).update(enc).digest().subarray(0, 10)
  const realFetch = globalThis.fetch
  const calls: any[] = []
  globalThis.fetch = (async (url: any, init: any) => {
    calls.push([String(url), init.redirect, init.headers.Origin])
    if (String(url).endsWith('/gone')) return new Response('', { status: 410 })
    if (String(url).endsWith('/slow')) return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)))
    if (String(url).endsWith('/short')) return new Response('123')
    if (String(url).endsWith('/large')) {
      return new Response(new ReadableStream({ pull: c => c.enqueue(new Uint8Array(1024 * 1024)) }))
    }
    return new Response(Buffer.concat([enc, mac]))
  }) as any
  try {
    assert.deepEqual(await wa.downloadAudio({ key: new Uint8Array(key), path: '/v/t62/abc' }), data)
    assert.deepEqual(await B.toBuffer(await B.downloadContentFromMessage({ mediaKey: key, directPath: '/v/t62/abc' }, 'audio')), data)
    await assert.rejects(wa.downloadAudio({ key, path: '/gone' }), (e: any) => e.status === 410 && e.message === 'HTTP 410')
    await assert.rejects(wa.downloadAudio({ key, path: '/slow' }, 50), /aborted due to timeout/)
    await assert.rejects(wa.downloadAudio({ key, path: '/short' }))
    await assert.rejects(wa.downloadAudio({ key, path: '/large' }), /the file is larger than 100 MB/)
    await assert.rejects(wa.downloadAudio({ key: crypto.randomBytes(32), path: '/v/t62/abc' }))
    assert.deepEqual(calls.filter((_, i) => i !== 1), ['/v/t62/abc', '/gone', '/slow', '/short', '/large', '/v/t62/abc']
      .map(x => [`https://mmg.whatsapp.net${x}`, 'error', 'https://web.whatsapp.com']))
  } finally {
    globalThis.fetch = realFetch
  }
})

test('media: the command line needs an ID and --output, and prints the sync line, the chat line and one line for each ID', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-test-'))
  const p = wa.paths(path.join(home, '.local/state/whatsapp'))
  wa.prepareState(p)
  const db = wa.openStore(p.db)
  wa.applyEvents(db, { 'messages.upsert': { type: 'notify', messages: [msg(DM, 'T1', { conversation: 'text' })] } })
  db.close()
  const run = (...a: string[]) => spawnSync(process.execPath, [WA, ...a], { env: { ...process.env, HOME: home }, encoding: 'utf8' })
  const out = path.join(home, 'out')
  const r = run('media', DM, 'T1', '--output', out, '--offline')
  assert.deepEqual([r.status, r.stdout.trim().split('\n')], [0, [
    'sync: off (--offline). Last complete sync: never.',
    `chat: +34600000001 (+34600000001, ${DM})`,
    '#T1 skipped: not a voice or audio message (text)',
  ]])
  assert.match(run('media', DM, '--output', out, '--offline').stderr, /^error: usage: wa.ts media CHAT ID/)
  assert.match(run('media', DM, 'T1', '--offline').stderr, /^error: usage: wa.ts media CHAT ID/)
})
