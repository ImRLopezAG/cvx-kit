// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference, type PaginationResult } from 'convex/server'
import type { ConvexCollectionClient } from '@tanstack/convex-db-collection'
import { createSync, createMemoryPersistence } from '../src/sync'
type Row = { _id: string }
const ref = makeFunctionReference<'query', {}, Row[]>('failure:list')
const page = makeFunctionReference<
	'query',
	{ paginationOpts: { cursor: string | null; numItems: number } },
	PaginationResult<Row>
>('failure:list')
const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
function network() {
	const slots: { send(): void; fail(): void }[] = []
	const client: ConvexCollectionClient = {
		onUpdate(query, _args, receive, fail) {
			const slot = {
				send: () =>
					receive(
						query === ref
							? [{ _id: 'server' }]
							: { page: [{ _id: 'server' }], continueCursor: '', isDone: true },
					),
				fail: () => fail?.(new Error('Access refused')),
			}
			slots.push(slot)
			const release = () => {}
			return Object.assign(release, { unsubscribe: release, getCurrentValue: () => undefined })
		},
	}
	return { client, slots }
}
for (const operation of ['mark', 'entries', 'remove'] as const)
	test(`retry completes refused snapshot cleanup after ${operation} fails`, async () => {
		const base = createMemoryPersistence()
		let broken = false
		const persistence = {
			...base,
			async mark(...input: Parameters<typeof base.mark>) {
				if (broken && operation === 'mark') throw new Error('storage unavailable')
				return base.mark(...input)
			},
			async entries(...input: Parameters<typeof base.entries>) {
				if (broken && operation === 'entries') throw new Error('storage unavailable')
				return base.entries(...input)
			},
			async remove(...input: Parameters<typeof base.remove>) {
				if (broken && operation === 'remove') throw new Error('storage unavailable')
				return base.remove(...input)
			},
		}
		const net = network(),
			sync = createSync({ client: net.client, scope: 'A', persistence })
		const source = sync.list(ref)
		source.utils.retain()
		void source.preload().catch(() => {})
		await turn()
		net.slots.at(-1)!.send()
		await source.utils.awaitSync()
		broken = true
		net.slots.at(-1)!.fail()
		await expect(source.utils.awaitSync()).rejects.toThrow('storage unavailable')
		await expect(sync.retryInvalidations()).rejects.toThrow('storage unavailable')
		await expect(sync.close()).rejects.toThrow('storage unavailable')
		broken = false
		await sync.retryInvalidations()
		await sync.close()
		expect(await base.entries('A')).toEqual([])
		expect((await base.pending('A')).some((key) => key?.startsWith('refusal:'))).toBe(true)
		const cold = createSync({ client: network().client, scope: 'A', persistence })
		const restored = cold.list(ref)
		void restored.preload().catch(() => {})
		await turn()
		expect(restored.toArray).toEqual([])
		await cold.close()
	})
for (const kind of ['list', 'grid'] as const)
	test(`initial marker read failure blocks historical ${kind} but permits live answers and retry`, async () => {
		const base = createMemoryPersistence(),
			seedNet = network()
		const seed = createSync({ client: seedNet.client, scope: 'A', persistence: base })
		const saved = kind === 'list' ? seed.list(ref) : seed.grid(page)
		void saved.preload().catch(() => {})
		await turn()
		seedNet.slots.at(-1)!.send()
		await ('utils' in saved ? saved.utils.awaitSync() : saved.awaitSync())
		await seed.close()
		let broken = true
		const persistence = {
			...base,
			async pending(scope: string) {
				if (broken) throw new Error('marker read unavailable')
				return base.pending(scope)
			},
		}
		const net = network(),
			sync = createSync({ client: net.client, scope: 'A', persistence })
		const view = kind === 'list' ? sync.list(ref) : sync.grid(page)
		if ('utils' in view) view.utils.retain()
		void view.preload().catch(() => {})
		await turn()
		const rows = () => ('utils' in view ? view.toArray : (view.getFrame()?.page ?? []))
		expect(rows()).toEqual([])
		net.slots.at(-1)!.send()
		await turn()
		expect(rows().map((row) => row._id)).toEqual(['server'])
		await expect(sync.retryInvalidations()).rejects.toThrow('marker read unavailable')
		broken = false
		await sync.retryInvalidations()
		const fresh = sync.list(ref, {}, { version: 'after-retry' })
		fresh.utils.retain()
		void fresh.preload().catch(() => {})
		await turn()
		net.slots.at(-1)!.send()
		await fresh.utils.awaitSync()
		expect(fresh.toArray.map((row) => row._id)).toEqual(['server'])
		await sync.close()
	})
test('retry completes a failed grant acknowledgement before allowing persisted recovery', async () => {
	const base = createMemoryPersistence()
	let broken = false
	const persistence = {
		...base,
		async unmark(...input: Parameters<typeof base.unmark>) {
			if (broken) throw new Error('ack unavailable')
			return base.unmark(...input)
		},
	}
	const net = network(),
		sync = createSync({ client: net.client, scope: 'A', persistence })
	const first = sync.list(ref)
	void first.preload().catch(() => {})
	await turn()
	net.slots.at(-1)!.fail()
	await first.utils.awaitSync().catch(() => {})
	broken = true
	const granted = sync.list(ref)
	void granted.preload().catch(() => {})
	await turn()
	net.slots.at(-1)!.send()
	await turn()
	expect(granted.toArray.map((row) => row._id)).toEqual(['server'])
	await expect(sync.retryInvalidations()).rejects.toThrow('ack unavailable')
	broken = false
	await sync.retryInvalidations()
	expect(await base.pending('A')).toEqual([])
	await sync.close()
})
for (const operation of ['mark', 'purge', 'unmark'] as const)
	test(`failed scope ${operation} remains observable until recovery`, async () => {
		const base = createMemoryPersistence()
		let broken = false
		const persistence = {
			...base,
			async mark(...input: Parameters<typeof base.mark>) {
				if (broken && operation === 'mark') throw new Error('scope unavailable')
				return base.mark(...input)
			},
			async purge(...input: Parameters<typeof base.purge>) {
				if (broken && operation === 'purge') throw new Error('scope unavailable')
				return base.purge(...input)
			},
			async unmark(...input: Parameters<typeof base.unmark>) {
				if (broken && operation === 'unmark') throw new Error('scope unavailable')
				return base.unmark(...input)
			},
		}
		const net = network(),
			sync = createSync({ client: net.client, scope: 'A', persistence })
		const source = sync.list(ref)
		void source.preload().catch(() => {})
		await turn()
		net.slots.at(-1)!.send()
		await source.utils.awaitSync()
		broken = true
		await expect(sync.purge()).rejects.toThrow('scope unavailable')
		await expect(sync.close()).rejects.toThrow('scope unavailable')
		await expect(sync.retryInvalidations()).rejects.toThrow('scope unavailable')
		broken = false
		await sync.retryInvalidations()
		await sync.close()
		expect(await base.entries('A')).toEqual([])
		expect(await base.pending('A')).toEqual([])
	})

test('a grant awaiting failed-refusal cleanup cannot acknowledge a newer refusal', async () => {
	const base = createMemoryPersistence()
	let broken = false,
		hold = false
	let entered!: () => void, release!: () => void
	const started = new Promise<void>((resolve) => {
		entered = resolve
	})
	const held = new Promise<void>((resolve) => {
		release = resolve
	})
	const persistence = {
		...base,
		async mark(...input: Parameters<typeof base.mark>) {
			if (broken) throw new Error('mark unavailable')
			return base.mark(...input)
		},
		async entries(scope: string) {
			if (hold) {
				hold = false
				entered()
				await held
			}
			return base.entries(scope)
		},
	}
	const net = network(),
		sync = createSync({ client: net.client, scope: 'A', persistence })
	const first = sync.list(ref)
	void first.preload().catch(() => {})
	await turn()
	broken = true
	net.slots.at(-1)!.fail()
	await first.utils.awaitSync().catch(() => {})
	broken = false
	const granted = sync.list(ref)
	void granted.preload().catch(() => {})
	await turn()
	hold = true
	net.slots.at(-1)!.send()
	await started
	const newer = sync.list(ref, {}, { version: 'newer', persist: false })
	void newer.preload().catch(() => {})
	await turn()
	net.slots.at(-1)!.fail()
	release()
	await newer.utils.awaitSync().catch(() => {})
	expect((await base.pending('A')).some((key) => key?.startsWith('refusal:'))).toBe(true)
	await sync.retryInvalidations()
	await sync.close()
})
