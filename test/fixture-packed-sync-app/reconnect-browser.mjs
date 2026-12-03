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
	ledgerFunction = 'ledger',
	authTiming = 'late',
	bursts = 3,
	waitMs = 16000,
}) {
	const events = [],
		outcomes = [],
		started = performance.now(),
		sockets = []
	const event = (type, data = {}) => events.push({ at: performance.now() - started, type, ...data })
	let current, fault
	const requestIndexes = new Map()
	const cutApplied = () => {
		if (!fault?.armed || !fault.applied || fault.cut) return
		fault.cut = true
		event('cut', { burst: fault.burst, connection: fault.socket.number })
		fault.socket.close()
	}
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
				if (
					fault &&
					message.type === 'MutationResponse' &&
					message.success &&
					requestIndexes.get(message.requestId) === fault?.index &&
					!fault.applied
				) {
					fault.applied = true
					fault.socket = this
					cutApplied()
				}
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
			if (message.type === 'Mutation') requestIndexes.set(message.requestId, message.args[0].index)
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
	const adapter = await indexedDbAdapter({
		name: `real-reconnect-${crypto.randomUUID()}`,
	})
	const kit = createKit({
		client,
		adapter,
		scope: 'fixture',
		auth: false,
		serverLedger: ledger,
	})
	const run = crypto.randomUUID()
	const rows = kit.collection({
		id: 'applications',
		query: ref('rows'),
		args: { run },
		mutations: {
			write: {
				mutation: ref(ledger ? ledgerFunction : 'plain'),
				optimistic: () => {},
			},
		},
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
		// Keep the nominal Accord cut, but under load wait for the target's actual
		// commit response before dropping it. This always exercises applied/lost-response.
		fault = { burst, index: burst * 13 + 5, armed: false, applied: false, cut: false }
		const drop = setTimeout(() => {
			fault.armed = true
			if (!fault.applied) event('cut-wait-backend', { burst, connection: current.number })
			cutApplied()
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
						Object.assign(outcome, {
							status: 'resolved',
							result,
							at: performance.now() - started,
						}),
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
		faultMode: 'applied-response',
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

// Fresh native requests intentionally share one ledger envelope: native session caching
// must not hide the real server ledger's replay authorization and retention behavior.
export async function runSecurity({ url, adminKey, token }) {
	const { ConvexHttpClient } = await import('convex/browser')
	const events = [],
		probes = []
	class CapturedSocket extends WebSocket {
		constructor(address) {
			super(address)
			this.addEventListener('message', (e) => events.push(JSON.parse(e.data)))
		}
	}
	const client = new ConvexClient(url, {
		webSocketConstructor: CapturedSocket,
		logger: false,
	})
	client.setAuth(async () => token)
	const admin = new ConvexHttpClient(url, { logger: false })
	admin.setAdminAuth(adminKey)
	const call = async (name, input) => {
		try {
			return {
				status: 'resolved',
				result: await client.mutation(ref(name), input),
			}
		} catch (error) {
			return { status: 'rejected', data: error.data, message: error.message }
		}
	}
	const unique = () => crypto.randomUUID()
	const run = unique(),
		clientId = unique()
	const input = {
		run,
		index: 701,
		kind: 'security',
		_sync: { clientId, seq: 1 },
	}
	try {
		const metadata = await client.query(ref('metadataSupport'), {})
		const optoutCaller = runReconnect({
			url,
			adminKey,
			token,
			sdk: 'simple',
			ledger: true,
			ledgerFunction: 'ledgerOptOut',
			bursts: 1,
		})
		const expiryRun = unique(),
			expiryClient = unique()
		const expiryInput = {
			run: expiryRun,
			index: 801,
			kind: 'permission',
			_sync: { clientId: expiryClient, seq: 1 },
		}
		const expiryOriginal = await call('ledgerPermission', expiryInput)
		const expiryStarted = Date.now()
		await admin.mutation(ref('maintain'), {
			run: expiryRun,
			clientId: expiryClient,
			legacy: false,
		})
		const permissionFresh = await call('ledgerPermission', {
			...expiryInput,
			_sync: { clientId: unique(), seq: 1 },
		})
		const original = await call('ledger', input)
		probes.push({
			name: 'cross-function',
			original,
			replay: await call('ledgerOther', input),
		})
		probes.push({
			name: 'different-args',
			original,
			replay: await call('ledger', { ...input, index: 702 }),
		})
		probes.push({
			name: 'identical',
			original,
			replay: await call('ledger', input),
		})
		const nestedRun = unique()
		const nestedInput = {
			run: nestedRun,
			index: 711,
			kind: 'nested',
			payload: { secret: 'original' },
			_sync: { clientId: unique(), seq: 1 },
		}
		probes.push({
			name: 'nested-customization',
			original: await call('ledgerNested', nestedInput),
			replay: await call('ledgerNested', { ...nestedInput, payload: { secret: 'changed' } }),
		})
		const optRun = unique(),
			optClient = unique()
		const optInput = {
			run: optRun,
			index: 901,
			kind: 'optout',
			_sync: { clientId: optClient, seq: 1 },
		}
		const optOriginal = await call('ledgerOptOut', optInput)
		probes.push({
			name: 'optout',
			original: optOriginal,
			replay: await call('ledgerOptOut', optInput),
			ledger: await admin.query(ref('inspectLedger'), { clientId: optClient }),
		})
		const legacyClient = unique(),
			legacyRun = unique()
		await admin.mutation(ref('maintain'), {
			run: legacyRun,
			clientId: legacyClient,
			legacy: true,
		})
		probes.push({
			name: 'legacy',
			replay: await call('ledger', {
				run: legacyRun,
				index: 903,
				kind: 'legacy',
				_sync: { clientId: legacyClient, seq: 1 },
			}),
		})
		// Actual elapsed wall time. No timestamp or retention field is forged.
		await pause(Math.max(0, expiryStarted + 61500 - Date.now()))
		probes.push({
			name: 'expired-permission',
			original: expiryOriginal,
			permissionFresh,
			elapsedMs: Date.now() - expiryStarted,
			replay: await call('ledgerPermission', expiryInput),
		})
		const applications = {}
		for (const [key, value] of Object.entries({
			binding: run,
			nested: nestedRun,
			optout: optRun,
			permission: expiryRun,
			legacy: legacyRun,
		}))
			applications[key] = await client.query(ref('rows'), { run: value })
		return {
			kind: 'security',
			probes,
			applications,
			events,
			metadata,
			bindingLedger: await admin.query(ref('inspectLedger'), { clientId }),
			optoutCaller: await optoutCaller,
		}
	} finally {
		await client.close()
	}
}
