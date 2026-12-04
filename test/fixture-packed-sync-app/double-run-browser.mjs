// Browser side of scripts/probe-real-double-run.mjs: one tab of the same viewer.
// Records every WebSocket frame (Connect session/count/maxObservedTimestamp, Authenticate,
// ModifyQuerySet, Mutation request ids and write ids) and every SDK socket stop/restart.
import { ConvexReactClient } from 'convex/react'
import { makeFunctionReference } from 'convex/server'
import { createKit } from './lib/sync'
import { indexedDbAdapter } from './lib/sync/browser'
const ref = (name) => makeFunctionReference('probe:' + name)
const started = performance.now()
const now = () => Math.round(performance.now() - started)
const frames = []
const sockets = []
const NativeSocket = globalThis.WebSocket
class RecordedSocket extends NativeSocket {
	constructor(...args) {
		super(...args)
		const connection = sockets.push(this)
		this.__connection = connection
		frames.push({ at: now(), connection, dir: 'open-start' })
		this.addEventListener('open', () => frames.push({ at: now(), connection, dir: 'open' }))
		this.addEventListener('close', (e) =>
			frames.push({ at: now(), connection, dir: 'close', code: e.code, reason: e.reason }),
		)
		this.addEventListener('message', (e) => {
			const m = JSON.parse(e.data)
			const f = { at: now(), connection, dir: 'in', type: m.type }
			if (m.type === 'MutationResponse') {
				f.requestId = m.requestId
				f.success = m.success
				f.ts = m.ts
				if (!m.success) f.error = String(m.result).slice(0, 200)
				if (m.errorData) f.errorData = m.errorData
			}
			if (m.type === 'Transition') f.endTs = m.endVersion?.ts
			if (m.type === 'AuthError' || m.type === 'FatalError') f.error = m.error
			frames.push(f)
		})
	}
	send(raw) {
		const m = JSON.parse(raw)
		const f = {
			at: now(),
			connection: this.__connection,
			dir: 'out',
			type: m.type,
			state: this.readyState,
		}
		if (m.type === 'Connect') {
			f.sessionId = m.sessionId
			f.connectionCount = m.connectionCount
			f.lastCloseReason = m.lastCloseReason
			f.maxObservedTimestamp = m.maxObservedTimestamp
		}
		if (m.type === 'Mutation') {
			f.requestId = m.requestId
			f.udfPath = m.udfPath
			f.writeId = m.args?.[0]?.writeId
			f.sync = m.args?.[0]?._sync
		}
		if (m.type === 'ModifyQuerySet') f.modifications = m.modifications?.length
		frames.push(f)
		super.send(raw)
	}
}
globalThis.WebSocket = RecordedSocket

export async function openTab({ url, token, mode, ledger, tab, store }) {
	const client = new ConvexReactClient(url, { unsavedChangesWarning: false, logger: false })
	client.setAuth(async () => token)
	// Instrument the SDK's own socket lifecycle calls so a kit-driven restart is visible.
	const base = client.sync
	const restarts = []
	for (const name of ['stop', 'tryRestart', 'restart', 'pause', 'resume', 'terminateSocket']) {
		const original = base.webSocketManager[name]
		if (!(original instanceof Function)) continue
		base.webSocketManager[name] = function (...args) {
			restarts.push({
				at: now(),
				call: name,
				stack: new Error().stack?.split('\n').slice(2, 6).join(' | '),
			})
			return original.apply(this, args)
		}
	}
	const writes = []
	const state = { tab, sessionId: base.sessionId, frames, restarts, writes }
	const run = store.run
	let rows, kit
	const target = ledger ? 'ledgerWrite' : 'plainA'
	if (mode !== 'control') {
		kit = createKit({
			client,
			adapter: indexedDbAdapter({ name: store.name }),
			scope: 'probe|viewer',
			serverLedger: ledger,
		})
		rows = kit.collection({
			id: 'effects',
			query: ref('rows'),
			args: { run },
			mutations: { write: { mutation: ref(target), optimistic: () => {} } },
		})
		await rows.preload()
		const end = performance.now() + 30000
		while (!rows.utils.getWriteState().canDeliver) {
			if (performance.now() > end) throw Error('kit not ready')
			await new Promise((r) => setTimeout(r, 25))
		}
	} else {
		await new Promise((resolve, reject) => {
			const stop = client.watchQuery(ref('rows'), { run }).onUpdate(() => {
				stop()
				resolve()
			})
			setTimeout(() => reject(Error('control not ready')), 30000)
		})
	}
	state.issue = (i, kind, writeId) => {
		const args = { run, writeId, kind, tab }
		const w = { i, kind, writeId, issuedAt: now() }
		writes.push(w)
		let reply
		try {
			reply =
				kind === 'kit'
					? rows.mutations.write(args)
					: kind === 'plainB'
						? client.mutation(ref('plainB'), args)
						: client.mutation(ref(target), args)
		} catch (error) {
			w.outcome = 'threw'
			w.message = String(error?.message).slice(0, 200)
			return
		}
		reply.then(
			() => {
				w.outcome = 'resolved'
				w.at = now()
			},
			(error) => {
				w.outcome = 'rejected'
				w.code = error?.code ?? error?.data?._sync
				w.message = String(error?.message).slice(0, 200)
				w.at = now()
			},
		)
	}
	state.cut = () => {
		for (const s of sockets) if (s.readyState <= 1) s.close()
		frames.push({ at: now(), dir: 'cut' })
	}
	state.settled = () => writes.every((w) => w.outcome !== undefined)
	state.dump = () => ({
		tab,
		sessionId: base.sessionId,
		frames,
		restarts,
		writes,
		writeState: rows?.utils.getWriteState(),
	})
	return state
}
