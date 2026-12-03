import { ConvexClient } from 'convex/browser'
import { ConvexReactClient } from 'convex/react'
import { makeFunctionReference } from 'convex/server'
import { createKit } from './lib/sync'
import { indexedDbAdapter } from './lib/sync/browser'
const pause = (ms) => new Promise((r) => setTimeout(r, ms))
const ref = (name) => makeFunctionReference('reconnect:' + name)
export async function runReconnect({
	url,
	adminKey,
	token,
	sdk,
	ledger,
	authTiming = 'late',
	bursts = 3,
	waitMs = 16000,
}) {
	const events = [],
		outcomes = [],
		started = performance.now(),
		sockets = []
	const event = (type, data = {}) => events.push({ at: performance.now() - started, type, ...data })
	let current
	class DelayedSocket {
		constructor(url) {
			this.ws = new WebSocket(url)
			current = this
			sockets.push(this)
			this.number = sockets.length
			this.ws.onopen = (e) => {
				event('open', { connection: this.number })
				this.onopen?.(e)
			}
			this.ws.onclose = (e) => {
				event('close', { connection: this.number, code: e.code })
				this.onclose?.(e)
			}
			this.ws.onerror = (e) => this.onerror?.(e)
			this.ws.onmessage = (e) => {
				const message = JSON.parse(e.data)
				event('receive-backend', { connection: this.number, message })
				setTimeout(() => {
					if (this.ws.readyState === 1) {
						event('receive-sdk', { connection: this.number, message })
						this.onmessage?.(e)
					}
				}, 500)
			}
		}
		get readyState() {
			return this.ws.readyState
		}
		send(raw) {
			const message = JSON.parse(raw)
			event('send-sdk', {
				connection: this.number,
				message: message.type === 'Authenticate' ? { type: message.type } : message,
			})
			setTimeout(() => {
				if (this.ws.readyState === 1) {
					event('send-backend', {
						connection: this.number,
						type: message.type,
						requestId: message.requestId,
					})
					this.ws.send(raw)
				}
			}, 500)
		}
		close() {
			this.ws.close()
		}
	}
	const client = new (sdk === 'simple' ? ConvexClient : ConvexReactClient)(url, {
		webSocketConstructor: DelayedSocket,
		logger: false,
		unsavedChangesWarning: false,
		expectAuth: !!token,
	})
	client.connectionState()
	if (token) {
		if (authTiming === 'late') await pause(100)
		client.setAuth(
			async () => token,
			(authenticated) => event('auth', { authenticated }),
		)
	} else
		client.setAdminAuth(adminKey, {
			subject: 'reconnect-fixture',
			issuer: 'https://fixture.local',
		})
	const adapter = await indexedDbAdapter({ name: `real-reconnect-${crypto.randomUUID()}` })
	const kit = createKit({ client, adapter, scope: 'fixture', auth: false, serverLedger: ledger })
	const run = crypto.randomUUID()
	const rows = kit.collection({
		id: 'applications',
		query: ref('rows'),
		args: { run },
		mutations: { write: { mutation: ref(ledger ? 'ledger' : 'plain'), optimistic: () => {} } },
	})
	await rows.preload()
	const until = async (fn) => {
		const end = performance.now() + 20000
		while (!fn()) {
			if (performance.now() > end) throw Error('ready timeout')
			await pause(20)
		}
	}
	await until(() => rows.utils.getWriteState().canDeliver)
	const snapshots = []
	for (let burst = 0; burst < bursts; burst++) {
		const start = performance.now(),
			pending = []
		const drop = setTimeout(() => {
			event('cut', { burst, connection: current.number })
			current.close()
		}, 4650)
		for (let i = 0; i < 13; i++) {
			await pause(Math.max(0, start + i * 800 - performance.now()))
			const index = burst * 13 + i,
				kind = i % 2 === 1 ? 'kit' : 'plain',
				args = { run, index, kind }
			const outcome = { burst, index, kind, status: 'pending' }
			outcomes.push(outcome)
			event('issue', { ...outcome })
			const reply =
				kind === 'kit' ? rows.mutations.write(args) : client.mutation(ref('plain'), args)
			pending.push(
				reply.then(
					(result) =>
						Object.assign(outcome, { status: 'resolved', result, at: performance.now() - started }),
					(error) =>
						Object.assign(outcome, {
							status: 'rejected',
							code: error?.code,
							message: error?.message,
							at: performance.now() - started,
						}),
				),
			)
		}
		clearTimeout(drop)
		await Promise.race([Promise.all(pending), pause(waitMs)])
		const base = client.client ?? client.sync
		snapshots.push({
			burst,
			state: rows.utils.getWriteState(),
			outbox: await adapter.outbox('fixture', (state) => structuredClone(state)),
			requests: [...(base?.requestManager?.inflightRequests ?? [])],
			remoteQuerySet: base?.remoteQuerySet?.timestamp?.()?.toString(),
			server: await client.query(ref('rows'), { run }),
		})
		event('burst-finished', {
			burst,
			pending: outcomes.filter((x) => x.status === 'pending').map((x) => x.index),
		})
	}
	const result = {
		sdk,
		ledger,
		authTiming,
		run,
		outcomes,
		snapshots,
		events,
		connections: sockets.length,
	}
	await kit.close()
	await client.close()
	await adapter.close()
	return result
}
