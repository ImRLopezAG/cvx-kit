// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit, kitCollection, type KitClient } from '../src/sync'
import { nativeClient } from './fixture-sync/native-client'

// This suite tests transport/lifecycle behavior with intentionally anonymous SDK sessions.
import { storageKinds, testStorage } from './fixture-sync/stores'

const query = makeFunctionReference<'query', {}, { _id: string }[]>('standalone:rows')
const write = makeFunctionReference<'mutation', {}, string>('standalone:write')

function customClient() {
	let online = false,
		calls = 0
	const client: KitClient = {
		onUpdate(_query, _args, yes) {
			queueMicrotask(() => yes([{ _id: 'A' }]))
			const off = () => {}
			return Object.assign(off, { unsubscribe: off, getCurrentValue: () => undefined })
		},
		connectionState: () => ({ isWebSocketConnected: online }),
		async mutation() {
			calls++
			throw new Error('definitive delivery rejection')
		},
	}
	return {
		client,
		online: () => {
			online = true
		},
		calls: () => calls,
	}
}

function observe<T>(promise: Promise<T>) {
	let result:
		| { status: 'pending' }
		| { status: 'success'; value: T }
		| { status: 'error'; error: Error } = { status: 'pending' }
	void promise.then(
		(value) => {
			result = { status: 'success', value }
		},
		(error) => {
			result = { status: 'error', error }
		},
	)
	return () => result
}

for (const kind of storageKinds)
	for (const serverLedger of [false, true])
		for (const sdk of ['custom', 'simple', 'react'] as const)
			for (const owner of sdk === 'custom'
				? (['standalone', 'kit'] as const)
				: (['standalone'] as const)) {
				test(`${sdk} ${kind} ledger=${serverLedger} ${owner}: release refuses pending writes promptly; close rejects stored caller and next owner sends once`, async () => {
					const fixture = await testStorage(kind)
					const firstCustom = customClient(),
						nextCustom = customClient()
					const firstNative = sdk === 'custom' ? undefined : nativeClient(sdk)
					let nextNative: ReturnType<typeof nativeClient> | undefined
					const options = {
						adapter: fixture.store,
						scope: 'A',
						serverLedger,
						writes: { retryMs: 10 },
					}
					const client = firstNative?.client ?? firstCustom.client
					const firstKit =
						owner === 'kit' ? createKit({ auth: false, ...options, client }) : undefined
					const rows = firstKit
						? firstKit.collection({ id: 'rows', query, mutations: { write } })
						: kitCollection({
								auth: false,
								...options,
								client,
								id: 'rows',
								query,
								mutations: { write },
							})
					let next: typeof rows | undefined
					const close = () => (firstKit ? firstKit.close() : rows.utils.close())
					try {
						const loading = rows.preload()
						if (firstNative) {
							await new Promise<void>((resolve) => setImmediate(resolve))
							firstNative.open()
							await expect.poll(() => firstNative.adds().length).toBe(1)
							firstNative.transition(firstNative.adds().at(-1)!.queryId, 'success', [])
							await loading
							firstNative.disconnect()
						}
						await loading
						const old = observe(rows.mutations.write({}))
						await rows.utils.flushWrites()
						expect(await fixture.store.outbox!('A', (state) => state.entries.length)).toBe(1)
						const released = observe(rows.utils.release())
						await expect.poll(() => released().status, { timeout: 300 }).toBe('error')
						expect(released()).toMatchObject({
							error: { message: expect.stringMatching(/pending session writes/i) },
						})
						expect(old().status).toBe('pending')
						const closed = observe(close())
						await expect.poll(() => closed().status, { timeout: 300 }).toBe('success')
						await expect.poll(() => old().status, { timeout: 300 }).toBe('error')
						expect.soft(old()).toMatchObject({
							error: {
								code: 'WRITE_STORED_ON_CLOSE',
								message: expect.stringMatching(/still stored/i),
							},
						})
						expect(await fixture.store.outbox!('A', (state) => state.entries.length)).toBe(1)
						expect(firstNative ? firstNative.mutations().length : firstCustom.calls()).toBe(0)
						nextCustom.online()
						nextNative = sdk === 'custom' ? undefined : nativeClient(sdk)
						next = kitCollection({
							auth: false,
							...options,
							client: nextNative?.client ?? nextCustom.client,
							id: 'rows',
							query,
							mutations: { write },
						})
						const reopening = next.preload()
						if (nextNative) {
							const net = nextNative
							await new Promise<void>((resolve) => setImmediate(resolve))
							net.open()
							await expect.poll(() => net.adds().length).toBe(1)
							net.transition(net.adds().at(-1)!.queryId, 'success', [])
							await reopening
							void next.utils.flushWrites()
							await expect.poll(() => net.mutations().length).toBe(1)
							net.rejectMutation()
						}
						await reopening
						await next.utils.flushWrites()
						await expect
							.poll(async () => fixture.store.outbox!('A', (state) => state.entries.length))
							.toBe(0)
						expect(nextNative ? nextNative.mutations().length : nextCustom.calls()).toBe(1)
						expect
							.soft(old())
							.toMatchObject({ status: 'error', error: { code: 'WRITE_STORED_ON_CLOSE' } })
					} finally {
						await next?.utils.close()
						await close()
						if (firstNative) await firstNative.reconnect()
						await firstNative?.client.close()
						await nextNative?.client.close()
						await fixture.cleanup()
					}
				})
			}
