// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { deliveryQueue, type DeliveryDefinition } from '../src/sync/delivery'
import { storageKinds, testStorage } from './fixture-sync/stores'
const definition: DeliveryDefinition = {
	targets: new Set(['rows']),
	activate: (_args, _id, answer) => answer(),
	landed: async () => true,
	confirmed() {},
}
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
for (const kind of storageKinds)
	for (const serverLedger of [false, true])
		for (const sent of [false, true])
			test(`${kind} ledger=${serverLedger} sent=${sent}: a live issuer keeps its real native result`, async () => {
				const storage = await testStorage(kind)
				let online = sent,
					ownSends = 0,
					peerSends = 0
				let resolve!: (value: string) => void
				const native = new Promise<string>((yes) => {
					resolve = yes
				})
				const common = {
					storage: storage.store,
					scope: 'A',
					protectIssuer: true,
					serverLedger,
					ledger: <T>(f: () => Promise<T>) => f(),
					retryMs: 100000,
				}
				const origin = deliveryQueue({
					...common,
					online: () => online,
					execute: () => {
						ownSends++
						return native
					},
				})
				origin.register('rows\nwrite', definition)
				let peer: ReturnType<typeof deliveryQueue> | undefined
				try {
					const reply = origin.enqueue('rows\nwrite', 'x:write', {})
					void reply.catch(() => {})
					await reply.stored
					if (sent) await expect.poll(() => ownSends).toBe(1)
					peer = deliveryQueue({
						...common,
						online: () => true,
						execute: async () => {
							peerSends++
							return 'peer-result'
						},
					})
					peer.register('rows\nwrite', definition)
					await peer.flush()
					for (let i = 0; i < 5; i++) await tick()
					expect(peerSends).toBe(0)
					expect(await storage.store.outbox!('A', (s) => s.entries.length)).toBe(1)
					online = true
					origin.changed()
					await expect.poll(() => ownSends).toBe(1)
					resolve('real-result')
					await expect(reply).resolves.toBe('real-result')
					await origin.flush()
					expect(peerSends).toBe(0)
				} finally {
					resolve('cleanup')
					await origin.close()
					origin.closeStoredCallers()
					await peer?.close()
					await storage.cleanup()
				}
			})

for (const kind of storageKinds)
	for (const replacement of [false, true])
		test(`${kind}: ${replacement ? 'session replacement keeps' : 'public close releases'} unsent issuer ownership`, async () => {
			const storage = await testStorage(kind)
			const callerOwner = {}
			let sends = 0
			const config = {
				storage: storage.store,
				scope: 'A',
				protectIssuer: true,
				callerOwner,
				ledger: <T>(action: () => Promise<T>) => action(),
				retryMs: 5,
				execute: async () => {
					sends++
					return 'real-result'
				},
			}
			const first = deliveryQueue({ ...config, online: () => false })
			first.register('rows\nwrite', definition)
			let next: ReturnType<typeof deliveryQueue> | undefined
			try {
				const reply = first.enqueue('rows\nwrite', 'x:write', {})
				void reply.catch(() => {})
				await reply.stored
				if (!replacement) first.closeStoredCallers()
				await first.close()
				if (!replacement)
					await expect(reply).rejects.toMatchObject({ code: 'WRITE_STORED_ON_CLOSE' })
				next = deliveryQueue({
					...config,
					callerOwner: replacement ? callerOwner : {},
					online: () => true,
				})
				next.register('rows\nwrite', definition)
				await next.flush()
				await expect.poll(() => sends).toBe(1)
				if (replacement) await expect(reply).resolves.toBe('real-result')
				await expect.poll(async () => storage.store.outbox!('A', (s) => s.entries.length)).toBe(0)
			} finally {
				first.closeStoredCallers()
				await first.close()
				next?.closeStoredCallers()
				await next?.close()
				await storage.cleanup()
			}
		})

test('prepared intent abandoned before handoff releases issuer ownership', async () => {
	const { acquireWriteIssuer } = await import('../src/sync/write-issuer')
	const storage = await testStorage('memory')
	let sends = 0
	const queue = deliveryQueue({
		storage: storage.store,
		scope: 'A',
		protectIssuer: true,
		online: () => true,
		ledger: (action) => action(),
		execute: async () => {
			sends++
			return 'result'
		},
	})
	queue.register('rows\nwrite', definition)
	let closing: Promise<void> | undefined
	const stop = queue.subscribe(() => {
		if (!closing && queue.state().pending.some((row) => row.status === 'sent'))
			closing = queue.close()
	})
	let release: (() => void) | undefined
	try {
		const reply = queue.enqueue('rows\nwrite', 'x:write', {})
		void reply.catch(() => {})
		await reply.stored
		await expect.poll(() => !!closing).toBe(true)
		await closing
		queue.closeStoredCallers()
		await expect(reply).rejects.toMatchObject({ code: 'WRITE_STORED_ON_CLOSE' })
		expect(sends).toBe(0)
		const id = await storage.store.outbox!('A', (state) => state.entries[0].id)
		release = await acquireWriteIssuer(id)
		expect(release).toBeTypeOf('function')
	} finally {
		release?.()
		stop()
		queue.closeStoredCallers()
		await queue.close()
		await storage.cleanup()
	}
})

test('a blocked issuer shortens an unrelated existing retry timer', async () => {
	const { vi } = await import('vite-plus/test')
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
	const storage = await testStorage('memory')
	const common = {
		storage: storage.store,
		scope: 'A',
		protectIssuer: true,
		ledger: <T>(f: () => Promise<T>) => f(),
		retryMs: 2000,
	}
	const origin = deliveryQueue({ ...common, online: () => false, execute: async () => 'origin' })
	origin.register('rows\nwrite', definition)
	let sends = 0
	let peer: ReturnType<typeof deliveryQueue> | undefined
	try {
		const reply = origin.enqueue('rows\nwrite', 'x:write', {})
		void reply.catch(() => {})
		await reply.stored
		await storage.store.outbox!('A', (state) => {
			const missing = {
				...state.entries[0],
				id: 'missing',
				fingerprint: 'missing',
				targets: ['other'],
			}
			Reflect.deleteProperty(missing, 'issuedBy')
			state.entries.unshift(missing)
		})
		peer = deliveryQueue({
			...common,
			online: () => true,
			execute: async () => {
				sends++
				return 'peer'
			},
		})
		peer.register('rows\nwrite', definition)
		await peer.flush()
		origin.closeStoredCallers()
		await origin.close()
		await vi.advanceTimersByTimeAsync(1000)
		for (let i = 0; i < 20; i++) await tick()
		expect(sends).toBe(1)
	} finally {
		origin.closeStoredCallers()
		await origin.close()
		peer?.closeStoredCallers()
		await peer?.close()
		vi.useRealTimers()
		await storage.cleanup()
	}
})
