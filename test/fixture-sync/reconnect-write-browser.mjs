import { ConvexClient } from 'convex/browser'
import { ConvexReactClient } from 'convex/react'
import { makeFunctionReference } from 'convex/server'
import { createKit } from '../../src/sync'
import { indexedDbAdapter } from '../../src/sync/browser'

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const timestamp = (n) => btoa(String.fromCharCode(n & 255, (n >> 8) & 255, 0, 0, 0, 0, 0, 0))
/** Actual SDK reconnect; controlled server deduplicates requests before delayed replies. */
export async function reconnectWriteBrowser({
	sdk, name, cut = true, count = 14, accord = false, cutAfter = 4, replayReplyDelay = 500,
}) {
	const started = performance.now(),
		events = [],
		ledger = new Map(),
		sockets = [],
		timers = new Set()
	let online = true,
		socket,
		tick = 0,
		latest = -1,
		failSecondary = false,
		secondaryQuery
	const event = (type, detail = {}) =>
		events.push({ at: performance.now() - started, type, ...detail })
	const later = (fn, ms = 500) => {
		const timer = setTimeout(() => {
			timers.delete(timer)
			fn()
		}, ms)
		timers.add(timer)
	}
	const emit = (connection, message) => {
		if (connection.readyState === 1) connection.onmessage?.({ data: JSON.stringify(message) })
	}
	function transition(connection) {
		if (connection.readyState !== 1) return
		event('transition', { connection: sockets.indexOf(connection) + 1 })
		const endVersion = {
			querySet: connection.querySet,
			identity: connection.identity,
			ts: timestamp(++tick),
		}
		emit(connection, {
			type: 'Transition',
			startVersion: connection.version,
			endVersion,
			modifications: [...connection.active].map((queryId) => {
				const failed = failSecondary && queryId === secondaryQuery
				const modification = { queryId, logLines: [], journal: null }
				if (failed)
					return { ...modification, type: 'QueryFailed', errorMessage: 'temporary secondary query failure' }
				return {
					...modification,
					type: 'QueryUpdated',
					value: [{ _id: 'row', name: latest < 0 ? 'initial' : 'write-' + latest }],
				}
			}),
		})
		connection.version = endVersion
	}
	class Socket {
		readyState = 0
		querySet = 0
		identity = 0
		active = new Set()
		version = { querySet: 0, identity: 0, ts: timestamp(0) }
		constructor() {
			socket = this
			sockets.push(this)
			event('socket-created', { connection: sockets.length })
			if (online) this.open()
		}
		open() {
			later(() => {
				if (this.readyState !== 0) return
				this.readyState = 1
				event('socket-open', { connection: sockets.indexOf(this) + 1 })
				this.onopen?.()
			})
		}
		send(raw) {
			const message = JSON.parse(raw)
			event('wire-send', {
				connection: sockets.indexOf(this) + 1,
				message: message.type,
				requestId: message.requestId,
				index: message.args?.[0]?.index,
			})
			// A sent request can reach the server even after its originating socket closes.
			later(() => {
				if (message.type === 'Authenticate') {
					this.identity = message.baseVersion + 1
					later(() => transition(this))
				} else if (message.type === 'ModifyQuerySet') {
					this.querySet = message.newVersion
					for (const modification of message.modifications)
						if (modification.type === 'Add') {
							this.active.add(modification.queryId)
							if (modification.udfPath === 'reconnect:secondary') secondaryQuery = modification.queryId
						} else this.active.delete(modification.queryId)
					later(() => transition(this))
				} else if (message.type === 'Mutation') {
					let entry = ledger.get(message.requestId)
					if (!entry) {
						const { index } = message.args[0]
						entry = {
							requestId: message.requestId,
							index,
							applications: 1,
							receives: 0,
							result: 'applied-' + index,
						}
						ledger.set(message.requestId, entry)
						latest = Math.max(latest, index)
						event('server-apply', { requestId: message.requestId, index })
					}
					entry.receives++
					later(() => {
						emit(this, {
							type: 'MutationResponse',
							requestId: message.requestId,
							success: true,
							result: entry.result,
							ts: timestamp(tick + 1),
							logLines: [],
						})
						transition(this)
					}, entry.receives > 1 ? replayReplyDelay : 500)
				}
			})
		}
		close() {
			if (this.readyState === 3) return
			this.readyState = 3
			event('socket-close', { connection: sockets.indexOf(this) + 1 })
			queueMicrotask(() => this.onclose?.({ code: 1006, reason: 'controlled transport drop' }))
		}
	}
	const SDK = sdk === 'simple' ? ConvexClient : ConvexReactClient
	const client = new SDK('https://reconnect-write.convex.cloud', {
		webSocketConstructor: Socket,
		logger: false,
		unsavedChangesWarning: false,
	})
	const adapter = await indexedDbAdapter({ name })
	const kit = createKit({ client, adapter, scope: 'A' })
	const mutation = makeFunctionReference('reconnect:write')
	const rows = kit.collection({
		id: 'rows',
		query: makeFunctionReference('reconnect:rows'),
		mutations: {
			write: {
				mutation,
				optimistic: (args, tx) =>
					tx.update('row', (row) => {
						row.name = args.name
					}),
			},
		},
	})
	const secondary = accord ? kit.collection({ id: 'secondary', query: makeFunctionReference('reconnect:secondary') }) : undefined
	const plain = accord && client.watchQuery ? client.watchQuery(makeFunctionReference('reconnect:plain'), {}) : undefined
	const stopPlain = plain?.onUpdate(() => {}) ?? (accord && client.onUpdate ? client.onUpdate(makeFunctionReference('reconnect:plain'), {}, () => {}) : undefined)
	const outcomes = [],
		issued = [],
		stored = []
	const state = () => ({ ...rows.utils.getWriteState(), status: rows.utils.getState().status })
	const stop = rows.utils.subscribeWrites(() => event('write-state', { state: state() }))
	async function until(predicate, label, ms = 15000) {
		const deadline = performance.now() + ms
		while (!predicate()) {
			if (performance.now() > deadline) throw Error(label)
			await pause(5)
		}
	}
	try {
		client.setAuth(
			async () => 'viewer-A',
			() => {},
		)
		void rows.preload().catch(() => {})
		void secondary?.preload().catch(() => {})
		await until(
			() => state().canDeliver && state().status === 'live',
			'initial viewer not confirmed',
		)
		const issuanceStart = performance.now()
		const restarting = cut ? (async () => {
			await until(
				() => [...ledger.values()].some((entry) => entry.index === cutAfter),
				'outstanding write never reached server',
			)
			await pause(100)
			if (cut === 'recovery') {
				event('secondary-query-failure')
				failSecondary = true
				transition(socket)
				failSecondary = false
				return
			}
			online = false
			event('drop-with-applied-write-outstanding', { index: cutAfter })
			socket.close()
			await pause(1200)
			online = true
			if (socket.readyState === 0) socket.open()
		})() : Promise.resolve()
		const completions = []
		for (let index = 0; index < count; index++) {
			await pause(Math.max(0, issuanceStart + index * 800 - performance.now()))
			const kind = index % 2 === 0 ? 'kit' : 'native',
				snapshot = state()
			const phase = !snapshot.online ? 'offline' : snapshot.canDeliver ? 'live' : 'confirming'
			issued.push({ index, kind, phase, at: performance.now() - started, state: snapshot })
			const args = { index, name: 'write-' + index }
			const reply = kind === 'kit' ? rows.mutations.write(args) : client.mutation(mutation, args)
			if (kind === 'kit') {
				void reply.stored.then(
					() => stored.push({ index, success: true, at: performance.now() - started }),
					(error) =>
						stored.push({ index, success: false, message: error?.message, code: error?.code }),
				)
			}
			completions.push(
				reply.then(
					(result) => outcomes.push({ index, kind, success: true, result, at: performance.now() - started }),
					(error) =>
						outcomes.push({
							index,
							kind,
							success: false,
							message: error?.message,
							code: error?.code,
						}),
				),
			)
		}
		await restarting
		await until(() => outcomes.length === count, 'write promises did not all settle', 20000)
		await Promise.all(completions)
		await until(
			() => state().canDeliver && state().pendingCount === 0,
			'delivery did not settle',
			15000,
		)
		return {
			sdk,
			issued,
			stored,
			outcomes,
			ledger: [...ledger.values()],
			events,
			connections: sockets.length,
			final: state(),
		}
	} finally {
		stop()
		stopPlain?.()
		await kit.close()
		const closing = client.close()
		if (socket.readyState === 0) socket.open()
		await closing
		await adapter.close()
		for (const timer of timers) clearTimeout(timer)
	}
}
