// @vitest-environment node
/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-chained-type-assertions -- Controlled WebSocket drives both installed SDKs. */
import { expect, test, vi } from 'vite-plus/test'
import { ConvexClient } from 'convex/browser'
import { ConvexReactClient } from 'convex/react'
import { makeFunctionReference } from 'convex/server'
import { createKit, memoryAdapter } from '../src/sync'
import { createMemoryInvalidationChannel, type SyncInvalidation } from '../src/sync/channel'
const settle = async () => {
	for (let i = 0; i < 10; i++) await new Promise<void>((resolve) => setImmediate(resolve))
}
for (const sdk of ['simple', 'react'] as const)
	for (const count of [2, 4])
		for (const mode of ['plain-once', 'plain-persistent', 'structured'] as const)
			test(`${sdk}: ${count} clients refresh once per plain cycle; ${mode}`, async () => {
				const nets = Array.from({ length: count }, () => retryWire(sdk))
				const adapter = memoryAdapter(),
					channel = createMemoryInvalidationChannel()
				const messages: SyncInvalidation[] = []
				const off = channel.subscribe((message) => messages.push(message))
				const kits = nets.map((net) =>
					createKit({ client: net.client, adapter, channel, scope: 'A' }),
				)
				const rows = kits.map((kit) =>
					kit.collection({
						id: 'rows',
						query: makeFunctionReference<'query', {}, { _id: string }[]>('retry:isolation'),
					}),
				)
				try {
					const ready = rows.map((row) => row.preload())
					for (const net of nets) net.client.setAuth(async () => 'viewer-A')
					await new Promise((resolve) => setTimeout(resolve, 10))
					for (const net of nets) {
						net.open()
						net.answer(net.adds()[0]!.queryId)
					}
					await Promise.all(ready)
					await Promise.all(rows.map((row) => row.utils.awaitSync()))
					vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
					nets[0]!.fail(nets[0]!.adds()[0]!.queryId, mode === 'structured')
					await settle()
					for (let i = 1; i < count; i++) {
						expect(rows[i]!.toArray).toEqual([])
						expect(nets[i]!.connections()).toBe(mode === 'structured' ? 1 : 2)
						if (mode !== 'structured') {
							nets[i]!.open()
							nets[i]!.answer(nets[i]!.adds()[0]!.queryId)
						}
					}
					await settle()
					if (mode !== 'structured') {
						for (const delay of [1000, 5000, 30000]) {
							await vi.advanceTimersByTimeAsync(delay)
							await settle()
							nets[0]!.open()
							if (mode === 'plain-persistent') nets[0]!.fail(nets[0]!.adds()[0]!.queryId)
							else nets[0]!.answer(nets[0]!.adds()[0]!.queryId)
							await settle()
							if (mode === 'plain-once') break
						}
						for (let i = 1; i < count; i++) {
							expect(nets[i]!.connections()).toBe(2)
							expect(rows[i]!.toArray.map((row) => row._id)).toEqual(['own-answer'])
						}
					}
					expect(messages.filter((message) => message.kind === 'invalidate')).toHaveLength(1)
					const fenced = mode !== 'plain-once'
					expect((await adapter.pending('A')).some((key) => key?.startsWith('refusal:'))).toBe(
						fenced,
					)
					if (fenced) {
						expect(await adapter.entries('A')).toEqual([])
						const fresh = retryWire(sdk),
							reload = createKit({ client: fresh.client, adapter, scope: 'A' })
						const restored = reload.collection({
							id: 'rows',
							query: makeFunctionReference<'query', {}, { _id: string }[]>('retry:isolation'),
						})
						void restored.preload().catch(() => {})
						await settle()
						expect(restored.toArray).toEqual([])
						await reload.close()
						fresh.finish()
						await fresh.client.close()
					}
				} finally {
					vi.useRealTimers()
					off()
					await Promise.all(kits.map((kit) => kit.close()))
					for (const net of nets) net.finish()
					await Promise.all(nets.map((net) => net.client.close()))
				}
			})
for (const sdk of ['simple', 'react'] as const)
	for (const trigger of ['online', 'visible', 'reconnect'] as const)
		test(`${sdk}: exhausted plain retries recover on ${trigger}`, async () => {
			const events = new EventTarget(),
				documentEvents = Object.assign(new EventTarget(), { visibilityState: 'hidden' })
			vi.stubGlobal('addEventListener', events.addEventListener.bind(events))
			vi.stubGlobal('removeEventListener', events.removeEventListener.bind(events))
			vi.stubGlobal('document', documentEvents)
			const net = retryWire(sdk),
				kit = createKit({ client: net.client, adapter: memoryAdapter(), scope: 'A' })
			const rows = kit.collection({
				id: 'rows',
				query: makeFunctionReference<'query', {}, { _id: string }[]>('retry:natural'),
			})
			try {
				const ready = rows.preload()
				net.client.setAuth(async () => 'viewer-A')
				await new Promise((resolve) => setTimeout(resolve, 10))
				net.open()
				net.answer(net.adds()[0]!.queryId)
				await ready
				vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
				net.fail(net.adds()[0]!.queryId)
				await settle()
				for (const delay of [1000, 5000, 30000]) {
					await vi.advanceTimersByTimeAsync(delay)
					await settle()
					net.open()
					net.fail(net.adds()[0]!.queryId)
					await settle()
				}
				expect(net.connections()).toBe(4)
				await vi.advanceTimersByTimeAsync(36001)
				expect(net.connections()).toBe(4)
				if (trigger === 'reconnect') {
					net.disconnect()
					await vi.advanceTimersByTimeAsync(30001)
				} else if (trigger === 'online') events.dispatchEvent(new Event('online'))
				else {
					documentEvents.visibilityState = 'visible'
					documentEvents.dispatchEvent(new Event('visibilitychange'))
				}
				await settle()
				expect(net.connections()).toBe(5)
				net.open()
				if (trigger === 'reconnect') {
					net.fail(net.adds()[0]!.queryId)
					await settle()
					await vi.advanceTimersByTimeAsync(1000)
					await settle()
					expect(net.connections()).toBe(6)
					net.open()
				}
				net.answer(net.adds()[0]!.queryId)
				await settle()
				expect(rows.toArray.map((row) => row._id)).toEqual(['own-answer'])
			} finally {
				vi.useRealTimers()
				await kit.close()
				net.finish()
				await net.client.close()
				vi.unstubAllGlobals()
			}
		})
test('rapid online flapping cannot rearm a plain cycle within sixty seconds', async () => {
	const events = new EventTarget()
	vi.stubGlobal('addEventListener', events.addEventListener.bind(events))
	vi.stubGlobal('removeEventListener', events.removeEventListener.bind(events))
	const net = retryWire('simple'),
		kit = createKit({ client: net.client, adapter: memoryAdapter(), scope: 'flap' })
	const rows = kit.collection({
		id: 'rows',
		query: makeFunctionReference<'query', {}, { _id: string }[]>('retry:flap'),
	})
	try {
		const ready = rows.preload()
		net.client.setAuth(async () => 'viewer-A')
		await new Promise((resolve) => setTimeout(resolve, 10))
		net.open()
		net.answer(net.adds()[0]!.queryId)
		await ready
		vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
		net.fail(net.adds()[0]!.queryId)
		await settle()
		for (const delay of [1000, 5000, 30000]) {
			await vi.advanceTimersByTimeAsync(delay)
			await settle()
			net.open()
			net.fail(net.adds()[0]!.queryId)
			await settle()
		}
		for (let i = 0; i < 30; i++) events.dispatchEvent(new Event('online'))
		await settle()
		expect(net.connections()).toBe(4)
		await vi.advanceTimersByTimeAsync(24000)
		events.dispatchEvent(new Event('online'))
		await settle()
		expect(net.connections()).toBe(5)
	} finally {
		vi.useRealTimers()
		await kit.close()
		net.finish()
		await net.client.close()
		vi.unstubAllGlobals()
	}
})
/** A QueryFailed without errorData is the SDK's plain/server-error path. */
function retryWire(kind: 'simple' | 'react') {
	type Message = {
		type: string
		newVersion?: number
		baseVersion?: number
		modifications?: {
			type: string
			queryId: number
			args?: { paginationOpts?: { cursor: string | null } }[]
		}[]
	}
	let socket!: Socket
	let connections = 0
	let version = { querySet: 0, identity: 0, ts: timestamp(0) }
	let tick = 0
	class Socket {
		onopen?: () => void
		onmessage?: (event: { data: string }) => void
		onclose?: (event: { reason: string; code: number }) => void
		readyState = 1
		opened = false
		sent: Message[] = []
		constructor() {
			connections++
			socket = this
		}
		send(value: string) {
			this.sent.push(JSON.parse(value))
		}
		close() {
			this.readyState = 3
			queueMicrotask(() => this.onclose?.({ reason: '', code: 1000 }))
		}
	}
	// SAFETY: the fixture implements the WebSocket methods exercised by these SDKs.
	const options = {
		webSocketConstructor: Socket as unknown as typeof WebSocket,
		logger: false as const,
		unsavedChangesWarning: false,
	}
	const client =
		kind === 'simple'
			? new ConvexClient('https://test.convex.cloud', options)
			: new ConvexReactClient('https://test.convex.cloud', options)
	type QueryResult = {
		type: 'QueryUpdated' | 'QueryFailed'
		queryId: number
		value?: { _id: string }[] | { page: { _id: string }[]; continueCursor: string; isDone: boolean }
		errorMessage?: string
		errorData?: { code: string }
		logLines: string[]
		journal: null
	}
	function transition(modification: QueryResult) {
		const endVersion = {
			querySet: socket.sent.filter((m) => m.type === 'ModifyQuerySet').at(-1)!.newVersion!,
			identity:
				(socket.sent.filter((m) => m.type === 'Authenticate').at(-1)?.baseVersion ?? -1) + 1,
			ts: timestamp(++tick),
		}
		socket.onmessage?.({
			data: JSON.stringify({
				type: 'Transition',
				startVersion: version,
				endVersion,
				modifications: [modification],
			}),
		})
		version = endVersion
	}
	return {
		client,
		connections: () => connections,
		disconnect() {
			socket.readyState = 3
			socket.onclose?.({ reason: 'network lost', code: 1006 })
		},
		finish() {
			if (!socket.opened) socket.onopen?.()
		},
		open() {
			socket.opened = true
			version = { querySet: 0, identity: 0, ts: timestamp(0) }
			socket.onopen?.()
		},
		adds: () =>
			socket.sent
				.filter((m) => m.type === 'ModifyQuerySet')
				.flatMap((m) => m.modifications ?? [])
				.filter((m) => m.type === 'Add'),
		answer(queryId: number) {
			transition({
				type: 'QueryUpdated',
				queryId,
				value: [{ _id: 'own-answer' }],
				logLines: [],
				journal: null,
			})
		},
		page(queryId: number, id: string, last: boolean) {
			transition({
				type: 'QueryUpdated',
				queryId,
				value: { page: [{ _id: id }], continueCursor: last ? '' : 'middle', isDone: last },
				logLines: [],
				journal: null,
			})
		},
		fail(queryId: number, structured = false) {
			const failure: QueryResult = {
				type: 'QueryFailed',
				queryId,
				errorMessage: 'Server Error Function execution timed out',
				logLines: [],
				journal: null,
			}
			if (structured) failure.errorData = { code: 'DENIED' }
			transition(failure)
		},
	}
}
function timestamp(n: number) {
	return btoa(String.fromCharCode(n & 255, 0, 0, 0, 0, 0, 0, 0))
}
