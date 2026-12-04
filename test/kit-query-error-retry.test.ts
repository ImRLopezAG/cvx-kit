// @vitest-environment node
/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-chained-type-assertions, typescript/no-this-alias -- The controlled WebSocket exercises both real SDKs without a backend. */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { expect, test, vi } from 'vite-plus/test'
import { ConvexClient } from 'convex/browser'
import { ConvexReactClient } from 'convex/react'
import { makeFunctionReference } from 'convex/server'
import { createKit, memoryAdapter, type KitClient } from '../src/sync'
import { createMemoryInvalidationChannel } from '../src/sync/channel'

const query = (name: string) => makeFunctionReference<'query', {}, { _id: string }[]>(name)
const identity = (name: string) => 'refusal:' + JSON.stringify(['A', name, {}])
const settle = async () => {
	for (let i = 0; i < 10; i++) await new Promise<void>((resolve) => setImmediate(resolve))
}

// The SDKs subscribe differently (onUpdate vs watchQuery), so the full schedule runs on both;
// every other scenario branches inside the kit and runs on one SDK.
for (const [sdk, scenario] of [
	['simple', 'bounded'],
	['react', 'bounded'],
	...(
		[
			'structured',
			'success',
			'peers',
			'peer before local',
			'two queries',
			'close',
			'release',
			'null scope',
			'later structured',
		] as const
	).map((scenario) => ['simple', scenario] as const),
] as const)
	test(`${sdk}: plain query retry ${scenario}`, async () => {
		const net = retryWire(sdk)
		const channel = createMemoryInvalidationChannel()
		const kit = createKit({ client: net.client, adapter: memoryAdapter(), channel, scope: 'A' })
		const names = scenario === 'two queries' ? ['retry:first', 'retry:second'] : ['retry:first']
		const rows = names.map((name) => kit.collection({ id: name, query: query(name) }))
		let closed = false
		try {
			const ready = rows.map((row) => row.preload())
			net.client.setAuth(async () => 'viewer-A')
			await new Promise((resolve) => setTimeout(resolve, 10))
			net.open()
			await expect.poll(() => net.adds().length).toBe(names.length)
			for (const add of net.adds()) net.answer(add.queryId)
			await Promise.all(ready)
			await Promise.all(rows.map((row) => row.utils.awaitSync()))
			vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
			if (scenario === 'peer before local')
				channel.publish({
					scope: 'A',
					origin: 'peer',
					kind: 'invalidate',
					identity: identity(names[0]!),
				})
			else for (const add of net.adds()) net.fail(add.queryId, scenario === 'structured')
			await settle()
			for (const row of rows) {
				expect(row.utils.getState().status).toBe('error')
				expect(row.toArray).toEqual([])
			}
			if (scenario === 'structured') {
				await vi.advanceTimersByTimeAsync(36_001)
				expect(net.connections()).toBe(1)
			} else if (scenario === 'success') {
				net.answer(net.adds()[0]!.queryId)
				await settle()
				expect(rows[0]!.toArray.map((row) => row._id)).toEqual(['own-answer'])
				await vi.advanceTimersByTimeAsync(36_001)
				expect(net.connections()).toBe(1)
			} else if (scenario === 'close') {
				await kit.close()
				closed = true
				await vi.advanceTimersByTimeAsync(36_001)
				expect(net.connections()).toBe(1)
			} else if (scenario === 'release') {
				await rows[0]!.utils.release()
				await vi.advanceTimersByTimeAsync(36_001)
				expect(net.connections()).toBe(1)
			} else if (scenario === 'null scope') {
				await kit.setScope(null)
				await vi.advanceTimersByTimeAsync(36_001)
				expect(net.connections()).toBe(1)
			} else if (scenario === 'later structured') {
				await vi.advanceTimersByTimeAsync(1000)
				await settle()
				expect(net.connections()).toBe(2)
				net.open()
				net.fail(net.adds()[0]!.queryId, true)
				await settle()
				await vi.advanceTimersByTimeAsync(36_001)
				expect(net.connections()).toBe(2)
				expect(rows[0]!.toArray).toEqual([])
			} else if (scenario === 'peers') {
				for (let i = 0; i < 8; i++)
					channel.publish({
						scope: 'A',
						origin: 'peer-' + i,
						kind: 'recover',
						identity: identity(names[0]!),
					})
				await settle()
				expect(net.connections()).toBe(2)
				await vi.advanceTimersByTimeAsync(1000)
				expect(net.connections()).toBe(2)
				net.open()
				net.answer(net.adds()[0]!.queryId)
				await settle()
				expect(rows[0]!.toArray.map((row) => row._id)).toEqual(['own-answer'])
				await vi.advanceTimersByTimeAsync(36_001)
				expect(net.connections()).toBe(2)
			} else {
				if (scenario === 'peer before local') {
					channel.publish({
						scope: 'A',
						origin: 'peer',
						kind: 'recover',
						identity: identity(names[0]!),
					})
					await settle()
				} else {
					await vi.advanceTimersByTimeAsync(999)
					expect(net.connections()).toBe(1)
					await vi.advanceTimersByTimeAsync(1)
					await settle()
				}
				expect(net.connections()).toBe(2)
				for (const [index, delay] of [5000, 30_000].entries()) {
					net.open()
					for (const add of net.adds()) {
						net.fail(add.queryId)
						net.fail(add.queryId)
					}
					await settle()
					await vi.advanceTimersByTimeAsync(delay - 1)
					expect(net.connections()).toBe(index + 2)
					await vi.advanceTimersByTimeAsync(1)
					await settle()
					expect(net.connections()).toBe(index + 3)
					for (const row of rows) expect(row.toArray).toEqual([])
				}
				net.open()
				for (const add of net.adds()) net.fail(add.queryId)
				await settle()
				await vi.advanceTimersByTimeAsync(36_001)
				expect(net.connections()).toBe(4)
				for (const add of net.adds()) net.answer(add.queryId)
				await settle()
				for (const row of rows)
					expect(row.toArray.map((entry) => entry._id)).toEqual(['own-answer'])
			}
		} finally {
			vi.useRealTimers()
			if (!closed) await kit.close()
			net.finish()
			await net.client.close()
			vi.useRealTimers()
		}
	})

for (const sdk of ['simple'] as const)
	test(`${sdk}: failing and successful tabs cannot replenish recovery attempts`, async () => {
		const bad = retryWire(sdk),
			good = retryWire(sdk),
			channel = createMemoryInvalidationChannel()
		const kits = [bad, good].map((net) =>
			createKit({ client: net.client, adapter: memoryAdapter(), channel, scope: 'A' }),
		)
		const rows = kits.map((kit) => kit.collection({ id: 'rows', query: query('retry:tabs') }))
		try {
			const ready = rows.map((row) => row.preload())
			for (const net of [bad, good]) net.client.setAuth(async () => 'viewer-A')
			await new Promise((resolve) => setTimeout(resolve, 10))
			for (const net of [bad, good]) {
				net.open()
				net.answer(net.adds()[0]!.queryId)
			}
			await Promise.all(ready)
			vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
			let opened = 1
			for (let wave = 0; wave < 6; wave++) {
				if (bad.connections() > opened) {
					bad.open()
					opened = bad.connections()
				}
				bad.fail(bad.adds()[0]!.queryId)
				await settle()
				expect(rows[0]!.toArray).toEqual([])
				if (!good.adds().length) good.open()
				good.answer(good.adds()[0]!.queryId)
				await settle()
				expect(good.connections()).toBe(2)
				expect(bad.connections()).toBeLessThanOrEqual(4)
			}
			expect(bad.connections()).toBeLessThanOrEqual(4)
			expect(rows[1]!.toArray.map((row) => row._id)).toEqual(['own-answer'])
		} finally {
			vi.useRealTimers()
			await Promise.all(kits.map((kit) => kit.close()))
			bad.finish()
			good.finish()
			await Promise.all([bad.client.close(), good.client.close()])
		}
	})

// Real-time subprocess probe (about 6 s); one representative.
for (const sdk of ['simple'] as const)
	for (const firstRefusal of ['local'] as const)
		test(`${sdk}: held lazy adoption retains the consumed retry budget ${firstRefusal}`, () => {
			const directory = mkdtempSync(resolve(tmpdir(), 'sync-retry-adoption-'))
			try {
				const original = readFileSync(resolve('src/sync/lazy.ts'), 'utf8')
				const source = original
					.replace(
						"loading = import('./collection')",
						"loading = (globalThis.engineEntered = true, globalThis.engineGate).then(() => import('./collection'))",
					)
					.replace(
						/(['"])(\.{1,2}\/[^'"]+)\1/g,
						(_match, quote, name) => quote + resolve('src/sync', name) + quote,
					)
					.replace(
						/from '(@tanstack\/db|convex\/server|convex\/values)'/g,
						(_match, name) => `from '${import.meta.resolve(name)}'`,
					)
				expect(source).not.toBe(original)
				writeFileSync(resolve(directory, 'lazy.ts'), source)
				const ownSource = readFileSync(resolve('test/kit-query-error-retry.test.ts'), 'utf8')
				const fixture = ownSource.slice(ownSource.lastIndexOf('function retryWire('))
				writeFileSync(
					resolve(directory, 'probe.ts'),
					`
import assert from 'node:assert/strict'
import { ConvexClient } from ${JSON.stringify(import.meta.resolve('convex/browser'))}
import { ConvexReactClient } from ${JSON.stringify(import.meta.resolve('convex/react'))}
import { makeFunctionReference } from ${JSON.stringify(import.meta.resolve('convex/server'))}
import { memoryAdapter } from ${JSON.stringify(resolve('src/sync/persistence.ts'))}
import { createMemoryInvalidationChannel } from ${JSON.stringify(resolve('src/sync/channel.ts'))}
import { createKit } from './lazy.ts'
let release
globalThis.engineEntered = false
globalThis.engineGate = new Promise(resolve => { release=resolve })
const wait = ms => new Promise(resolve=>setTimeout(resolve,ms))
const net = retryWire(${JSON.stringify(sdk)})
const channel = createMemoryInvalidationChannel()
const kit = createKit({client:net.client,adapter:memoryAdapter(),channel,scope:'A',beforeScope(){}})
const rows = kit.collection({id:'rows',query:makeFunctionReference('retry:lazy'),mutations:{write:makeFunctionReference('retry:write')}})
void rows.preload().catch(()=>{})
try {
 net.client.setAuth(async ()=>'viewer-A')
 await wait(20)
 net.open()
 net.answer(net.adds()[0].queryId)
 await wait(20)
 assert.equal(globalThis.engineEntered,true,'engine continuation must actually be held')
 assert.deepEqual(rows.toArray.map(row=>row._id),['own-answer'])
 if (${JSON.stringify(firstRefusal)} === 'peer') {
  const identity = 'refusal:' + JSON.stringify(['A','retry:lazy',{}])
  channel.publish({scope:'A',origin:'peer',kind:'invalidate',identity})
  await wait(20)
  channel.publish({scope:'A',origin:'peer',kind:'recover',identity})
 } else net.fail(net.adds()[0].queryId)
 await wait(1100)
 assert.equal(net.connections(),2,'shell must consume first retry')
 net.open()
 net.fail(net.adds()[0].queryId)
 release()
 await wait(1100)
 assert.equal(net.connections(),2,'engine adoption must not replenish first retry')
 await wait(4100)
 assert.equal(net.connections(),3,'engine must retain second retry at five seconds')
 assert.deepEqual(rows.toArray,[])
} finally {
 release()
 
 await kit.close()
 
 net.finish(); await net.client.close()
}
${fixture}
`,
				)
				execFileSync('bun', ['--no-env-file', resolve(directory, 'probe.ts')], {
					cwd: process.cwd(),
					timeout: 15000,
					stdio: 'pipe',
				})
			} finally {
				rmSync(directory, { recursive: true, force: true })
			}
		}, 20000)

for (const sdk of ['simple', 'react'] as const)
	test(`${sdk}: automatic retry fences every retained page until its own answer`, async () => {
		const net = retryWire(sdk),
			adapter = memoryAdapter()
		const kit = createKit({ client: net.client, adapter, scope: 'A', auth: false })
		const pages = makeFunctionReference<
			'query',
			{ paginationOpts: { cursor: string | null; numItems: number } },
			{ page: { _id: string }[]; continueCursor: string; isDone: boolean }
		>('retry:pages')
		const rows = kit.collection({ id: 'pages', query: pages, pageSize: 1 })
		const frames: string[][] = []
		const stop = rows.subscribeChanges(() => frames.push(rows.toArray.map((row) => row._id)))
		try {
			const ready = rows.preload()
			net.open()
			await expect.poll(() => net.adds().length).toBe(1)
			net.page(net.adds()[0]!.queryId, 'old-first', false)
			await ready
			const more = rows.loadMore()
			await expect.poll(() => net.adds().length).toBe(3)
			const first = net.adds().findLast((add) => add.args?.[0]?.paginationOpts?.cursor === null)!
			const second = net.adds().find((add) => add.args?.[0]?.paginationOpts?.cursor === 'middle')!
			net.page(first.queryId, 'old-first', false)
			net.page(second.queryId, 'old-second', true)
			await more
			await rows.utils.awaitSync()
			vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
			net.fail(first.queryId)
			await settle()
			frames.length = 0
			await vi.advanceTimersByTimeAsync(1000)
			await settle()
			expect(net.connections()).toBe(2)
			net.open()
			net.page(first.queryId, 'new-first', false)
			await settle()
			expect(rows.toArray).toEqual([])
			expect(frames.every((frame) => frame.length === 0)).toBe(true)
			expect(await adapter.pending('A')).toContain(identity('retry:pages'))
			net.page(second.queryId, 'new-second', true)
			await settle()
			expect(rows.toArray.map((row) => row._id)).toEqual(['new-first', 'new-second'])
			expect(
				frames.every((frame) => frame.length === 0 || frame.join() === 'new-first,new-second'),
			).toBe(true)
		} finally {
			vi.useRealTimers()
			stop.unsubscribe()
			await kit.close()
			net.finish()
			await net.client.close()
		}
	})

test('custom query subscriptions retain independent retry budgets', async () => {
	const callbacks: {
		success: (rows: { _id: string }[]) => void
		failure: (error: Error) => void
		active: boolean
	}[] = []
	const client: KitClient = {
		onUpdate(_ref, _args, success, failure) {
			// SAFETY: this fixture only sends the declared array query result.
			const record = {
				success: success as (rows: { _id: string }[]) => void,
				failure: failure!,
				active: true,
			}
			callbacks.push(record)
			const stop = () => {
				record.active = false
			}
			return Object.assign(stop, { unsubscribe: stop, getCurrentValue: () => undefined })
		},
	}
	const kit = createKit({ client, adapter: memoryAdapter(), scope: 'A', auth: false })
	const rows = ['first', 'second'].map((id) => kit.collection({ id, query: query('retry:custom') }))
	try {
		const ready = rows.map((row) => row.preload())
		await expect.poll(() => callbacks.length).toBe(2)
		for (const callback of callbacks) callback.success([{ _id: 'old' }])
		await Promise.all(ready)
		vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
		for (const callback of callbacks) callback.failure(new Error('Server Error'))
		await settle()
		await vi.advanceTimersByTimeAsync(1000)
		await settle()
		expect(callbacks).toHaveLength(4)
		expect(callbacks.slice(0, 2).every((callback) => !callback.active)).toBe(true)
		callbacks[2]!.success([{ _id: 'own-first' }])
		callbacks[3]!.failure(new Error('Still failing'))
		await settle()
		await vi.advanceTimersByTimeAsync(5000)
		await settle()
		expect(callbacks).toHaveLength(5)
		expect(callbacks[2]!.active).toBe(true)
		expect(rows[1]!.toArray).toEqual([])
		callbacks[2]!.success([{ _id: 'own-first' }])
		callbacks[4]!.success([{ _id: 'own-second' }])
		await settle()
		expect(rows[1]!.toArray.map((row) => row._id)).toEqual(['own-second'])
	} finally {
		vi.useRealTimers()
		await kit.close()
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
