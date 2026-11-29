// @vitest-environment node
/* oxlint-disable anti-slop/no-unknown-parameters -- The controlled transport exposes opaque subscription results. */
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference, type PaginationResult } from 'convex/server'
import type { ConvexCollectionClient } from '@tanstack/convex-db-collection'
import { createSync, createMemoryPersistence, createMemoryInvalidationChannel } from '../src/sync'
import { unsafeTrustGeneratedSyncManifest } from '../src/filters'
import { browseQueryMetadata } from '../src/querying'
import { browse } from './fixture-sync/functions'

type Row = { _id: string; status: string; budget: number; name: string }
const row: Row = { _id: 'a', status: 'active', budget: 1, name: 'one' }
type Args = { tenant: string; filters: { status?: string } }
const args: Args = { tenant: 't', filters: { status: 'active' } }
const one = makeFunctionReference<'query', typeof args, Row | null>('projects:browse')
const list = makeFunctionReference<'query', typeof args, Row[]>('projects:browse')
const page = makeFunctionReference<
	'query',
	typeof args & { paginationOpts: { cursor: string | null; numItems: number } },
	PaginationResult<Row>
>('projects:browse')
const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
function network() {
	const slots: {
		receive(value: unknown): void
		deliver(): void
		fail(error: Error): void
		active: boolean
	}[] = []
	let answering = false
	const client: ConvexCollectionClient = {
		onUpdate(_ref, _args, receive, fail) {
			const deliver = () =>
				receive(
					_ref === one
						? row
						: _ref === list
							? [row]
							: { page: [row], continueCursor: 'next', isDone: false },
				)
			const slot = { receive, deliver, fail: fail ?? (() => {}), active: true }
			slots.push(slot)
			if (answering) queueMicrotask(deliver)
			const release = () => {
				slot.active = false
			}
			return Object.assign(release, { unsubscribe: release, getCurrentValue: () => undefined })
		},
	}
	return {
		client,
		slots,
		answer() {
			answering = true
			for (const slot of slots) if (slot.active) slot.deliver()
		},
	}
}
const kinds = ['one', 'list', 'paginated', 'grid'] as const
const variants = ['same', 'pageSize', 'cursor', 'version', 'order', 'memory', 'derived'] as const
const stages = ['mounted', 'idle', 'new', 'session'] as const
const cases = (['local', 'peer'] as const).flatMap((origin) =>
	kinds.flatMap((kind) =>
		stages.flatMap((stage) => variants.map((variant) => ({ origin, kind, stage, variant }))),
	),
)
test.each(cases)(
	'refusal $origin / $kind / $stage / $variant fences all read shapes until a grant',
	async ({ origin, kind, stage, variant }) => {
		const persistence = createMemoryPersistence(),
			channel = createMemoryInvalidationChannel()
		const manifest = unsafeTrustGeneratedSyncManifest({
			'projects:browse': (await browseQueryMetadata(browse))!,
		})
		const options =
			variant === 'pageSize'
				? { pageSize: 2 }
				: variant === 'cursor'
					? { cursor: 'next' }
					: variant === 'version'
						? { version: '2' }
						: variant === 'order'
							? { order: 'other' }
							: {}
		function acquire(sync: ReturnType<typeof createSync>, broad = false, memory = false) {
			const input = broad ? { tenant: 't', filters: {} } : args
			const opts = { ...options, persist: !memory }
			if (kind === 'grid') {
				const view = sync.grid(page, input, opts)
				return {
					rows: () => view.getFrame()?.page ?? [],
					start: () => view.preload(),
					live: () => view.awaitSync(),
					release: () => view.dispose(),
				}
			}
			const source =
				kind === 'one'
					? sync.one(one, input, opts)
					: kind === 'list'
						? sync.list(list, input, opts)
						: sync.paginated(page, input, opts)
			const release = source.utils.retain()
			return {
				release,
				rows: () => source.toArray,
				start: () => source.preload(),
				live: () => source.utils.awaitSync(),
			}
		}
		const seedNet = network(),
			seed = createSync({ client: seedNet.client, scope: 'A', persistence, manifest })
		const seeded = acquire(seed, variant === 'derived' && (kind === 'list' || kind === 'paginated'))
		void seeded.start().catch(() => {})
		await turn()
		seedNet.answer()
		await seeded.live()
		await seed.close()
		const net = network()
		const sync = createSync({
			client: net.client,
			scope: 'A',
			persistence,
			manifest,
			channel,
			idleMs: stage === 'idle' ? 1 : 15000,
		})
		let subject =
			stage === 'mounted' || stage === 'idle'
				? acquire(sync, false, variant === 'memory')
				: undefined
		if (subject) {
			const restored = subject.start()
			void restored.catch(() => {})
			await turn()
			if (variant === 'memory') {
				for (let pass = 0; pass < 2; pass++) {
					// Snapshot active watches: a grid may replace its unbounded watch during delivery.
					for (const slot of net.slots.filter((slot) => slot.active)) slot.deliver()
					await turn()
				}
			}
			if (variant !== 'memory') await restored
			expect(subject.rows().length).toBeGreaterThan(0)
			if (stage === 'idle') {
				await subject.release()
				await new Promise((r) => setTimeout(r, 5))
			}
		}
		const refusingNet = origin === 'local' ? net : network()
		const refusingSync =
			origin === 'local'
				? sync
				: createSync({ client: refusingNet.client, scope: 'A', persistence, channel })
		// Refusal shape and storage policy deliberately differ from the requested alias.
		const refused = refusingSync.list(list, args, { persist: false })
		const releaseRefused = refused.utils.retain()
		void refused.preload().catch(() => {})
		await turn()
		refusingNet.slots.at(-1)!.fail(new Error('Access refused'))
		await expect(refused.utils.awaitSync()).rejects.toThrow()
		await refusingSync.retryInvalidations()
		await sync.retryInvalidations()
		if (subject) expect(subject.rows()).toEqual([])
		const current =
			stage === 'session'
				? createSync({ client: net.client, scope: 'A', persistence, manifest, channel })
				: sync
		subject = acquire(current, false, variant === 'memory')
		void subject.start().catch(() => {})
		await turn()
		expect(subject.rows()).toEqual([])
		// A refused target may not remain stored, while a distinct broader candidate may remain.
		for (const entry of await persistence.entries('A')) {
			const stored = JSON.parse(JSON.parse(entry.key)[7])
			expect(stored.filters).not.toEqual(args.filters)
		}
		// A new authoritative grant in any shape clears the family fence.
		const grant = current.list(list, args, { persist: false, version: 'grant' })
		const releaseGrant = grant.utils.retain()
		void grant.preload().catch(() => {})
		await turn()
		net.slots.at(-1)!.receive([row])
		await grant.utils.awaitSync()
		expect(grant.toArray.map((r) => r._id)).toEqual([row._id])
		const recovered = acquire(current, false, variant === 'memory')
		void recovered.start().catch(() => {})
		await turn()
		net.answer()
		await recovered.live()
		expect(recovered.rows().length).toBeGreaterThan(0)
		releaseRefused()
		releaseGrant()
		await current.close()
		await sync.close()
		if (refusingSync !== sync) await refusingSync.close()
	},
)

test('driver conformance rejects a driver that ignores refusal tombstones', async () => {
	const { checkPersistence } = await import('../src/sync')
	const base = createMemoryPersistence()
	const broken = {
		...base,
		async mark(scope: string, ...keys: (string | null)[]) {
			await base.mark(scope, ...keys.filter((key) => !key?.startsWith('refusal:')))
		},
	}
	await expect(checkPersistence(broken)).rejects.toThrow()
})

for (const error of [
	new Error('offline'),
	Object.assign(new Error('expired cursor'), { code: 'invalid-cursor' }),
	Object.assign(new Error('Access refused for cursor token'), { code: 'invalid-cursor' }),
])
	test(`a ${error.message} failure does not deny equivalent aliases`, async () => {
		const net = network(),
			persistence = createMemoryPersistence()
		const sync = createSync({ client: net.client, scope: 'A', persistence })
		const saved = sync.list(list, args, { version: 'saved' })
		saved.utils.retain()
		void saved.preload().catch(() => {})
		await turn()
		net.slots.at(-1)!.receive([row])
		await saved.utils.awaitSync()
		const failed = sync.list(list, args, { version: 'other' })
		failed.utils.retain()
		void failed.preload().catch(() => {})
		await turn()
		net.slots.at(-1)!.fail(error)
		await expect(failed.utils.awaitSync()).rejects.toThrow(error.message)
		expect(saved.toArray.map((r) => r._id)).toEqual(['a'])
		expect((await persistence.pending('A')).some((key) => key?.startsWith('refusal:'))).toBe(false)
		await sync.close()
	})

test('late retired success and failure cannot grant or revoke a replacement', async () => {
	const net = network(),
		persistence = createMemoryPersistence()
	const sync = createSync({ client: net.client, scope: 'A', persistence })
	const view = sync.grid(page, args)
	void view.preload().catch(() => {})
	await turn()
	const obsolete = net.slots[0]!
	obsolete.fail(new Error('Access refused'))
	await expect(view.awaitSync()).rejects.toThrow()
	const replacement = sync.list(list, args)
	replacement.utils.retain()
	void replacement.preload().catch(() => {})
	await turn()
	obsolete.receive({ page: [row], continueCursor: 'x', isDone: true })
	await turn()
	expect(replacement.toArray).toEqual([])
	expect((await persistence.pending('A')).some((key) => key?.startsWith('refusal:'))).toBe(true)
	net.slots.at(-1)!.receive([row])
	await replacement.utils.awaitSync()
	obsolete.fail(new Error('Access refused'))
	await turn()
	expect(replacement.toArray.map((r) => r._id)).toEqual(['a'])
	expect((await persistence.pending('A')).some((key) => key?.startsWith('refusal:'))).toBe(false)
	await sync.close()
})

test('a queued grant acknowledgement cannot erase a later refusal tombstone', async () => {
	const base = createMemoryPersistence()
	let hold = false,
		unlock!: () => void,
		entered!: () => void
	const held = new Promise<void>((resolve) => {
		unlock = resolve
	})
	const started = new Promise<void>((resolve) => {
		entered = resolve
	})
	const persistence = {
		...base,
		async write(...input: Parameters<typeof base.write>) {
			if (hold) {
				entered()
				await held
			}
			return base.write(...input)
		},
	}
	const net = network(),
		sync = createSync({ client: net.client, scope: 'A', persistence })
	const broad = sync.list(list, { tenant: 't', filters: {} })
	broad.utils.retain()
	void broad.preload().catch(() => {})
	await turn()
	net.slots.at(-1)!.receive([row])
	await broad.utils.awaitSync()
	hold = true
	net.slots.at(-1)!.receive([{ ...row, _id: 'held' }])
	await started
	const first = sync.list(list, args, { persist: false })
	first.utils.retain()
	void first.preload().catch(() => {})
	await turn()
	net.slots.at(-1)!.fail(new Error('Access refused'))
	const grant = sync.list(list, args, { persist: false, version: 'grant' })
	grant.utils.retain()
	void grant.preload().catch(() => {})
	await turn()
	net.slots.at(-1)!.receive([row])
	await turn()
	expect(grant.toArray.map((r) => r._id)).toEqual(['a'])
	net.slots.at(-1)!.fail(new Error('Access refused'))
	unlock()
	await sync.retryInvalidations()
	expect((await base.pending('A')).some((key) => key?.startsWith('refusal:'))).toBe(true)
	await sync.close()
})
