// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import type { ConvexCollectionClient } from '@tanstack/convex-db-collection'
import {
	createSync,
	createMemoryPersistence,
	createMemoryInvalidationChannel,
	type SyncPersistence,
} from '../src/sync'
type Row = { _id: string }
const ref = makeFunctionReference<'query', {}, Row[]>('failure:list')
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

function deferred() {
	let resolve!: () => void
	const promise = new Promise<void>((r) => (resolve = r))
	return { promise, resolve }
}
const status = async (p: Promise<unknown>) =>
	Promise.race([
		p.then(
			() => 'success',
			() => 'failure',
		),
		new Promise<string>((r) => setTimeout(() => r('pending'), 30)),
	])
async function seeded(persistence: SyncPersistence) {
	const net = network()
	const sync = createSync({ client: net.client, scope: 'A', persistence })
	const source = sync.list(ref)
	source.utils.retain()
	void source.preload().catch(() => {})
	await turn()
	net.slots.at(-1)!.send()
	await source.utils.awaitSync()
	return { net, sync, source }
}
test('close must not report success while purge is held after prior close', async () => {
	const base = createMemoryPersistence(),
		hold = deferred()
	let holding = false
	const persistence = {
		...base,
		async purge(scope: string) {
			if (holding) await hold.promise
			return base.purge(scope)
		},
	}
	const { sync } = await seeded(persistence)
	await sync.close()
	holding = true
	const purging = sync.purge()
	await turn()
	const observed = await status(sync.close())
	const onDisk = (await base.entries('A')).length
	hold.resolve()
	await purging
	expect(onDisk).toBe(1)
	expect(observed).toBe('pending')
	await sync.close()
})
test('fence-only initial marker load failure must not be hidden by close', async () => {
	const base = createMemoryPersistence()
	let calls = 0
	const persistence = {
		...base,
		async pending(scope: string) {
			if (++calls === 2) throw new Error('fence unavailable')
			return base.pending(scope)
		},
	}
	const sync = createSync({ client: network().client, scope: 'A', persistence })
	await turn()
	expect(await status(sync.close())).toBe('failure')
})
test('explicit purge recovery should clear a cached rejected close', async () => {
	const base = createMemoryPersistence()
	let broken = false
	const persistence = {
		...base,
		async remove(...a: Parameters<typeof base.remove>) {
			if (broken) throw new Error('remove unavailable')
			return base.remove(...a)
		},
	}
	const { sync, net, source } = await seeded(persistence)
	broken = true
	net.slots.at(-1)!.fail()
	await source.utils.awaitSync().catch(() => {})
	expect(await status(sync.close())).toBe('failure')
	broken = false
	await sync.purge()
	expect(await status(sync.close())).toBe('success')
})
test('successful recovered writes should clear a mounted resource persistenceError', async () => {
	const base = createMemoryPersistence()
	let broken = true
	const persistence = {
		...base,
		async pending(scope: string) {
			if (broken) throw new Error('temporary pending')
			return base.pending(scope)
		},
	}
	const net = network(),
		sync = createSync({ client: net.client, scope: 'A', persistence })
	const source = sync.list(ref)
	source.utils.retain()
	void source.preload().catch(() => {})
	await turn()
	net.slots.at(-1)!.send()
	await turn()
	broken = false
	await sync.retryInvalidations()
	net.slots.at(-1)!.send()
	await source.utils.awaitSync()
	expect((await base.entries('A')).length).toBe(1)
	expect(source.utils.getState().persistenceError).toBeUndefined()
	await sync.close()
})
test('memory-only awaitSync must wait for pending durable grant acknowledgement', async () => {
	const base = createMemoryPersistence(),
		hold = deferred()
	let holding = false
	const persistence = {
		...base,
		async unmark(...a: Parameters<typeof base.unmark>) {
			if (holding) await hold.promise
			return base.unmark(...a)
		},
	}
	const { sync, net, source } = await seeded(persistence)
	net.slots.at(-1)!.fail()
	await source.utils.awaitSync().catch(() => {})
	const grant = sync.list(ref, {}, { persist: false })
	grant.utils.retain()
	void grant.preload().catch(() => {})
	await turn()
	holding = true
	net.slots.at(-1)!.send()
	await turn()
	const awaiting = grant.utils.awaitSync()
	const result = await status(awaiting)
	hold.resolve()
	await awaiting
	expect(await base.pending('A')).toEqual([])
	await sync.close()
	expect(result).toBe('pending')
})

test('purge after close drains a recovery already queued on that session', async () => {
	const base = createMemoryPersistence(),
		entered = deferred(),
		held = deferred()
	let holding = false
	const persistence = {
		...base,
		async pending(scope: string) {
			if (holding) {
				holding = false
				entered.resolve()
				await held.promise
			}
			return base.pending(scope)
		},
	}
	const { sync } = await seeded(persistence)
	await sync.close()
	holding = true
	const retry = sync.retryInvalidations()
	await entered.promise
	const purging = sync.purge()
	const observed = await status(purging)
	held.resolve()
	await retry
	await purging
	await sync.close()
	expect(observed).toBe('pending')
})

test('a queued write skipped after eviction cannot erase the preceding write failure', async () => {
	const base = createMemoryPersistence(),
		channel = createMemoryInvalidationChannel(),
		entered = deferred(),
		held = deferred()
	let failing = false
	const persistence = {
		...base,
		async write(...input: Parameters<typeof base.write>) {
			if (failing) {
				failing = false
				entered.resolve()
				await held.promise
				throw new Error('write unavailable')
			}
			return base.write(...input)
		},
	}
	const net = network(),
		sync = createSync({ client: net.client, scope: 'A', persistence, channel })
	const source = sync.list(ref)
	source.utils.retain()
	void source.preload().catch(() => {})
	await turn()
	net.slots.at(-1)!.send()
	await source.utils.awaitSync()
	failing = true
	net.slots.at(-1)!.send()
	await entered.promise
	net.slots.at(-1)!.send()
	await turn()
	channel.publish({ scope: 'A', identity: source.id, origin: 'peer', kind: 'evict' })
	held.resolve()
	const observed = await status(source.utils.awaitSync())
	const error = source.utils.getState().persistenceError
	await sync.retryInvalidations()
	await sync.close()
	expect(observed).toBe('failure')
	expect(error).toMatchObject({ message: 'write unavailable' })
})
