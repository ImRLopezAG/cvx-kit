// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import type { ConvexCollectionClient } from '@tanstack/convex-db-collection'
import { createMemoryPersistence, createSync } from '../src/sync'
const ref = makeFunctionReference<'query', {}, { _id: string }[]>('test:list')
const turn = () => new Promise<void>((r) => setTimeout(r, 0))
function network(initial = true) {
	let active = 0
	let receive: (rows: { _id: string }[]) => void = () => {}
	let fail: (error: Error) => void = () => {}
	const client: ConvexCollectionClient = {
		onUpdate(_ref, _args, r, f) {
			active++
			receive = r
			fail = f ?? (() => {})
			if (initial) queueMicrotask(() => r([{ _id: 'old' }]))
			return () => {
				active--
			}
		},
	}
	return {
		client,
		active: () => active,
		send: (id: string) => receive([{ _id: id }]),
		refuse: () => fail(new Error('denied')),
	}
}
for (const action of ['refusal', 'purge'] as const)
	test(`${action} records a durable marker before a preceding held write drains`, async () => {
		const base = createMemoryPersistence()
		let hold = false,
			unlock!: () => void
		const gate = new Promise<void>((r) => (unlock = r))
		const persistence = {
			...base,
			async write(...input: Parameters<typeof base.write>) {
				if (hold) await gate
				return base.write(...input)
			},
		}
		const net = network(),
			sync = createSync({ client: net.client, scope: 'A', persistence })
		const c = sync.list(ref),
			release = c.utils.retain()
		await c.utils.awaitSync()
		hold = true
		net.send('pending')
		await turn()
		let purging: Promise<void> | undefined
		if (action === 'refusal') net.refuse()
		else purging = sync.purge()
		try {
			await turn()
			expect(await base.pending('A')).toContain(action === 'refusal' ? c.id : null)
			const cold = createSync({ client: network(false).client, scope: 'A', persistence: base })
			const restored = cold.list(ref)
			void restored.preload().catch(() => {})
			await turn()
			expect(restored.toArray).toEqual([])
			await cold.close()
		} finally {
			unlock()
			release()
			if (purging) await purging
			else await sync.close()
		}
	})

test('driver conformance rejects implementations that ignore both byte caps', async () => {
	const { checkPersistence } = await import('../src/sync')
	const base = createMemoryPersistence()
	const broken = {
		...base,
		write: (scope: string, key: string, value: string, policy?: Parameters<typeof base.write>[3]) =>
			base.write(
				scope,
				key,
				value,
				policy
					? { ...policy, maxBytes: Number.MAX_SAFE_INTEGER, maxEntryBytes: Number.MAX_SAFE_INTEGER }
					: policy,
			),
	}
	await expect(checkPersistence(broken)).rejects.toThrow()
})

test('driver conformance rejects policy writes that bypass identity markers', async () => {
	const { checkPersistence } = await import('../src/sync')
	const base = createMemoryPersistence()
	const broken = {
		...base,
		async write(
			scope: string,
			key: string,
			value: string,
			policy?: Parameters<typeof base.write>[3],
		) {
			const markers = await base.pending(scope)
			if (markers.includes(key)) await base.unmark(scope, key)
			const result = await base.write(scope, key, value, policy)
			if (markers.includes(key)) await base.mark(scope, key)
			return result
		},
	}
	await expect(checkPersistence(broken)).rejects.toThrow()
})
