// @vitest-environment node
import { expect, test } from 'vite-plus/test'
import { makeFunctionReference } from 'convex/server'
import { createKit } from '../src/sync'
test('deliberate purge then pending sign-out never emits an error state', async () => {
	const kit = createKit({
		scope: 'a',
		client: {
			onUpdate(_r, _a, receive) {
				queueMicrotask(() => receive([{ _id: 'row' }]))
				const stop = () => {}
				return Object.assign(stop, { unsubscribe: stop, getCurrentValue: () => [{ _id: 'row' }] })
			},
		},
	})
	const rows = kit.collection({
		id: 'rows',
		query: makeFunctionReference<'query', {}, { _id: string }[]>('logout:rows'),
	})
	await rows.preload()
	await rows.utils.awaitSync()
	const statuses: string[] = []
	const off = rows.utils.subscribeState(() => statuses.push(rows.utils.getState().status))
	try {
		await kit.purge()
		await kit.setScope(null)
		expect(statuses).not.toContain('error')
		expect(rows.toArray).toEqual([])
		expect(rows.utils.getState().status).toBe('loading')
	} finally {
		off()
		await kit.close()
	}
})
