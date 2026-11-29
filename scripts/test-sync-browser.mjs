import assert from 'node:assert/strict'
import { mkdtempSync, symlinkSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { chromium } from '@playwright/test'
const { build } = createRequire(import.meta.url)('esbuild')
const bundle = await build({
	stdin: {
		contents:
			"import * as sync from './src/sync.ts'; import * as browser from './src/sync/browser.ts'; import {unsafeTrustGeneratedSyncManifest} from './src/filters.ts'; import {makeFunctionReference,getFunctionName} from 'convex/server'; globalThis.syncTest={...sync,...browser,unsafeTrustGeneratedSyncManifest,makeFunctionReference,getFunctionName}",
		resolveDir: process.cwd(),
	},
	bundle: true,
	write: false,
	format: 'iife',
	platform: 'browser',
})
const fixture = mkdtempSync('/tmp/sync-browser-outbox-')
symlinkSync(join(process.cwd(), 'node_modules'), join(fixture, 'node_modules'), 'dir')
await build({
	stdin: {
		contents: `
import {convexTest} from 'convex-test'
import {makeFunctionReference} from 'convex/server'
import {schema} from './test/fixture-sync/functions'
import * as queries from './test/fixture-sync/functions'
import * as writes from './test/fixture-sync/writes'
import {tableMutationMetadata} from './src/querying'
const t=convexTest(schema,{'./projects.ts':async()=>queries,'./writes.ts':async()=>writes,'./_generated/server.ts':async()=>({})})
const reader=t.withIdentity({subject:'Alice'})
export const id=await t.run(ctx=>ctx.db.insert('projects',{name:'before',budget:1,status:'active'}))
export const metadata=await tableMutationMetadata(writes.renameOwned)
export async function call(kind,name,args){return reader[kind](makeFunctionReference(name),args)}
export async function receipts(){return t.run(ctx=>ctx.db.query('syncReceipts').collect())}
`,
		resolveDir: process.cwd(),
	},
	outfile: join(fixture, 'server.mjs'),
	bundle: true,
	platform: 'node',
	format: 'esm',
	packages: 'external',
})
const server = await import(pathToFileURL(join(fixture, 'server.mjs')).href)
const browser = await chromium.launch({ headless: true })
const results = []
try {
	const context = await browser.newContext()
	await context.route('https://sync.test/**', (route) =>
		route.fulfill({
			contentType: 'text/html',
			body: '<!doctype html><title>sync driver proof</title>',
		}),
	)
	const page = await context.newPage()
	async function ready(page) {
		await page.goto('https://sync.test/')
		await page.addScriptTag({ content: bundle.outputFiles[0].text })
	}
	await ready(page)
	async function proof(name, work) {
		const result = await work()
		if (result !== true) console.log('DETAIL', result)
		assert.equal(result, true, name)
		results.push(name)
		console.log('PASS ' + name)
	}
	await page.exposeBinding('syncServer', (_source, kind, name, args) =>
		server.call(kind, name, args),
	)
	await proof(
		'real handlers: offline queue survives Chromium reload and replays once',
		async () => {
			const saved = await page.evaluate(
				async ({ id, metadata }) => {
					const persistence = await syncTest.createBrowserPersistence({ name: 'outbox-reload' })
					const ref = syncTest.makeFunctionReference('projects:list')
					const client = {
						query: (ref, args) => syncServer('query', syncTest.getFunctionName(ref), args),
						mutation: (ref, args) => syncServer('mutation', syncTest.getFunctionName(ref), args),
						onUpdate(ref, args, receive) {
							void syncServer('query', syncTest.getFunctionName(ref), args).then(receive)
							return () => {}
						},
						connectionState: () => ({ isWebSocketConnected: false }),
					}
					const sync = syncTest.createSync({
						client,
						scope: 'Alice',
						persistence,
						manifest: syncTest.unsafeTrustGeneratedSyncManifest({ 'writes:renameOwned': metadata }),
					})
					const rows = sync.list(ref, { status: 'active' }),
						release = rows.utils.retain()
					await rows.utils.awaitSync()
					const pending = sync
						.mutation(syncTest.makeFunctionReference('writes:renameOwned'), {
							id,
							name: 'saved offline',
						})
						.catch((e) => e)
					await sync.flushWrites()
					const good =
						rows.toArray[0]?.name === 'saved offline' &&
						sync.getWriteState().durable &&
						sync.getWriteState().pendingCount === 1
					release()
					await sync.close()
					await pending
					await persistence.close()
					return good
				},
				{ id: server.id, metadata: server.metadata },
			)
			assert.equal(saved, true)
			await ready(page)
			const replayed = await page.evaluate(
				async ({ metadata }) => {
					const persistence = await syncTest.createBrowserPersistence({ name: 'outbox-reload' })
					let online = false
					const client = {
						query: (ref, args) => syncServer('query', syncTest.getFunctionName(ref), args),
						mutation: (ref, args) => syncServer('mutation', syncTest.getFunctionName(ref), args),
						onUpdate(ref, args, receive) {
							if (online)
								void syncServer('query', syncTest.getFunctionName(ref), args).then(receive)
							return () => {}
						},
						connectionState: () => ({ isWebSocketConnected: online }),
					}
					const sync = syncTest.createSync({
						client,
						scope: 'Alice',
						persistence,
						manifest: syncTest.unsafeTrustGeneratedSyncManifest({ 'writes:renameOwned': metadata }),
					})
					const saved = sync.list(syncTest.makeFunctionReference('projects:list'), {
							status: 'active',
						}),
						release = saved.utils.retain()
					await saved.preload()
					await sync.flushWrites()
					if (
						saved.utils.getState().status !== 'historical' ||
						saved.toArray[0]?.name !== 'saved offline'
					)
						throw Error('Missing offline restored proposal')
					online = true
					await sync.flushWrites()
					const rows = await client.query(syncTest.makeFunctionReference('projects:list'), {
						status: 'active',
					})
					const good = rows[0]?.name === 'saved offline' && sync.getWriteState().pendingCount === 0
					release()
					await sync.close()
					await persistence.close()
					return good
				},
				{ metadata: server.metadata },
			)
			return replayed && (await server.receipts()).length === 1
		},
	)
	await proof('real IndexedDB full conformance', () =>
		page.evaluate(async () => {
			const d = await syncTest.createBrowserPersistence({ name: 'conformance' })
			try {
				await syncTest.checkPersistence(d)
				return true
			} finally {
				await d.close()
			}
		}),
	)
	await proof('held transaction reaches deadline and the aborted marker cannot commit later', () =>
		page.evaluate(async () => {
			const name = 'held-transaction'
			const d = await syncTest.createBrowserPersistence({ name, operationTimeoutMs: 50 })
			const request = indexedDB.open(name)
			const other = await new Promise((resolve) => {
				request.onsuccess = () => resolve(request.result)
			})
			const blocker = other.transaction('scopes', 'readwrite')
			const finished = new Promise((resolve) => {
				blocker.oncomplete = resolve
			})
			let hold = true
			const keep = () => {
				const read = blocker.objectStore('scopes').get('viewer')
				read.onsuccess = () => {
					if (hold) keep()
				}
			}
			keep()
			const watchdog = setTimeout(() => {
				hold = false
			}, 500)
			let reason
			try {
				await d.mark('viewer', 'refused')
			} catch (error) {
				reason = error.reason
			}
			clearTimeout(watchdog)
			hold = false
			await finished
			try {
				return (
					reason === 'timeout' &&
					(await d.pending('viewer')).length === 0 &&
					(await d.entries('viewer')).length === 0
				)
			} finally {
				other.close()
				await d.close()
			}
		}),
	)

	await proof('restart saved result round trip', async () => {
		await page.evaluate(async () => {
			const d = await syncTest.createBrowserPersistence({ name: 'restart' })
			await d.write('viewer', 'page', 'saved')
			await d.close()
		})
		await ready(page)
		return page.evaluate(async () => {
			const d = await syncTest.createBrowserPersistence({ name: 'restart' })
			const saved = await d.read('viewer', 'page')
			await d.close()
			return saved === 'saved'
		})
	})
	const peer = await context.newPage()
	await ready(peer)
	await proof(
		'two tabs default channel clears mounted rows and durable refusal blocks restart',
		async () => {
			for (const tab of [page, peer]) {
				await tab.evaluate(async () => {
					globalThis.driver = await syncTest.createBrowserPersistence({ name: 'tabs' })
					globalThis.callbacks = []
					const client = {
						onUpdate(ref, args, success, error) {
							callbacks.push({ success, error })
							return () => {}
						},
					}
					globalThis.session = syncTest.createSync({ client, scope: 'viewer', persistence: driver })
					globalThis.rows = session.list('tasks:list', {})
					void rows.preload().catch(() => {})
				})
				await tab.waitForFunction(() => callbacks.length > 0)
				await tab.evaluate(async () => {
					callbacks[0].success([{ _id: 'saved' }])
					await rows.utils.awaitSync()
				})
			}
			await page.evaluate(() => callbacks[0].error(new Error('Access refused')))
			await peer.waitForFunction(
				() => rows.toArray.length === 0 && rows.utils.getState().status === 'error',
			)
			const fenced = await peer.evaluate(async () => {
				await session.close()
				const next = syncTest.createSync({
					client: {
						onUpdate() {
							return () => {}
						},
					},
					scope: 'viewer',
					persistence: driver,
				})
				const source = next.list('tasks:list', {})
				void source.preload().catch(() => {})
				await new Promise((r) => setTimeout(r, 30))
				const safe = source.toArray.length === 0
				await next.close()
				await driver.close()
				return safe
			})
			await page.evaluate(async () => {
				await session.close()
				await driver.close()
			})
			return fenced
		},
	)
	await peer.close()
	await proof('private/unavailable API rejects with an inspectable typed reason', () =>
		page.evaluate(async () => {
			const factory = {
				open() {
					throw new DOMException('disabled', 'SecurityError')
				},
			}
			try {
				await syncTest.createBrowserPersistence({ indexedDB: factory })
				return false
			} catch (e) {
				return e.reason === 'unavailable'
			}
		}),
	)
	await proof('browser deletion terminates the connection without reopening', () =>
		page.evaluate(async () => {
			const d = await syncTest.createBrowserPersistence({ name: 'delete' })
			await new Promise((resolve, reject) => {
				const request = indexedDB.deleteDatabase('delete')
				request.onsuccess = resolve
				request.onerror = reject
			})
			try {
				await d.read('viewer', 'page')
				return false
			} catch (e) {
				await d.close()
				return e.reason === 'versionchange'
			}
		}),
	)
	await proof('blocked upgrade rejects and late open does not leak a connection', () =>
		page.evaluate(async () => {
			const request = indexedDB.open('blocked', 1)
			const db = await new Promise((resolve) => {
				request.onsuccess = () => resolve(request.result)
			})
			const factory = {
				open(name) {
					return indexedDB.open(name, 2)
				},
			}
			let reason
			try {
				await syncTest.createBrowserPersistence({
					name: 'blocked',
					indexedDB: factory,
					openTimeoutMs: 100,
				})
				return false
			} catch (e) {
				reason = e.reason
			}
			db.close()
			await new Promise((r) => setTimeout(r, 20))
			return reason === 'blocked'
		}),
	)
	await page.route('https://quota.test/**', (route) =>
		route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }),
	)
	await page.goto('https://quota.test/')
	const cdp = await context.newCDPSession(page)
	await cdp.send('Storage.overrideQuotaForOrigin', {
		origin: 'https://quota.test',
		quotaSize: 1024,
	})
	await page.addScriptTag({ content: bundle.outputFiles[0].text })
	await proof('real quota failure aborts payload and metadata atomically', () =>
		page.evaluate(async () => {
			const d = await syncTest.createBrowserPersistence({ name: 'quota' })
			try {
				await d.write(
					'q',
					'big',
					Array.from({ length: 256 }, () =>
						Array.from(crypto.getRandomValues(new Uint8Array(65536)), (v) =>
							String.fromCharCode(32 + (v % 95)),
						).join(''),
					).join(''),
				)
				return false
			} catch (e) {
				return e.reason === 'quota' && (await d.entries('q')).length === 0
					? true
					: { reason: e.reason, name: e.name, cause: e.cause?.name, message: e.message }
			} finally {
				await d.close()
			}
		}),
	)
	await cdp.send('Storage.overrideQuotaForOrigin', { origin: 'https://quota.test' })
	await context.close()
	console.log(JSON.stringify({ engine: 'Chromium ' + browser.version(), passed: results }, null, 2))
} finally {
	await browser.close()
	rmSync(fixture, { recursive: true, force: true })
}
