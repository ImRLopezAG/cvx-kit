import React, { useLayoutEffect, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { ConvexClient } from 'convex/browser'
import { ConvexReactClient } from 'convex/react'
import { makeFunctionReference } from 'convex/server'
import { createLiveQueryCollection } from '@tanstack/db'
import { useLiveQuery } from '@tanstack/react-db'
import { createKit } from '../../src/sync'
import { indexedDbAdapter } from '../../src/sync/browser'

const pause = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))
const timestamp = (n) => btoa(String.fromCharCode(n & 255, (n >> 8) & 255, 0, 0, 0, 0, 0, 0))
/** Real SDKs, IndexedDB and React; the protocol peer is controlled, not a backend. */
export async function atomicRestoreBrowser({ name, sdk, resultKind, offline = false }) {
	let online = !offline,
		socket,
		scheduled = false,
		querySet = 0,
		tick = 0
	let version = { querySet: 0, identity: 0, ts: timestamp(0) }
	const active = new Set(),
		events = []
	const started = performance.now()
	function answer() {
		const row = { _id: 'row', name: 'saved' }
		if (resultKind === 'object') return row
		if (resultKind === 'page') return { page: [row], continueCursor: '', isDone: true }
		return [row]
	}
	function transition() {
		if (!online || socket.readyState !== 1) return
		const endVersion = { querySet, identity: 0, ts: timestamp(++tick) }
		socket.onmessage?.({
			data: JSON.stringify({
				type: 'Transition',
				startVersion: version,
				endVersion,
				modifications: [...active].map((queryId) => ({
					type: 'QueryUpdated',
					queryId,
					value: answer(),
					logLines: [],
					journal: null,
				})),
			}),
		})
		version = endVersion
	}
	class Socket {
		readyState = 0
		constructor() {
			socket = this
			if (online)
				queueMicrotask(() => {
					this.readyState = 1
					this.onopen?.()
				})
			else
				queueMicrotask(() => {
					this.readyState = 3
					this.onclose?.({ code: 1006, reason: 'offline' })
				})
		}
		send(raw) {
			const message = JSON.parse(raw)
			if (message.type === 'Mutation') throw Error('Offline queued write reached the wire')
			if (message.type !== 'ModifyQuerySet') return
			querySet = message.newVersion
			for (const change of message.modifications)
				if (change.type === 'Add') active.add(change.queryId)
				else active.delete(change.queryId)
			if (!scheduled) {
				scheduled = true
				queueMicrotask(() => {
					scheduled = false
					transition()
				})
			}
		}
		close() {
			this.readyState = 3
			queueMicrotask(() => this.onclose?.({ code: 1000, reason: '' }))
		}
	}
	const SDK = sdk === 'simple' ? ConvexClient : ConvexReactClient
	const client = new SDK('https://atomic-restore.convex.cloud', {
		webSocketConstructor: Socket,
		logger: false,
		unsavedChangesWarning: false,
	})
	const adapter = indexedDbAdapter({ name })
	const kit = createKit({ client, adapter, scope: 'A', auth: false })
	const declaration = {
		id: 'rows',
		query: makeFunctionReference('atomic:' + resultKind),
		mutations: {
			rename: {
				mutation: makeFunctionReference('atomic:rename'),
				optimistic: (args, tx) =>
					tx.update('row', (row) => {
						row.name = args.name
					}),
			},
		},
	}
	if (resultKind === 'page') declaration.pageSize = 1
	const rows = kit.collection(declaration)
	let dependent,
		rendered = []
	const names = (collection) => collection?.toArray.map((row) => row.name) ?? []
	const readState = rows.utils.getState
	const record = (event, state = readState()) =>
		events.push({
			event,
			at: performance.now() - started,
			status: state.status,
			source: names(rows),
			dependent: names(dependent),
			rendered: [...rendered],
		})
	rows.utils.getState = () => {
		const state = readState()
		record('getState', state)
		return state
	}
	const stopState = rows.utils.subscribeState(() => record('state:notification'))
	const stopRows = rows.subscribeChanges(() => record('source:notification'))
	dependent = createLiveQueryCollection((q) => q.from({ row: rows }))
	const stopDependent = dependent.subscribeChanges(() => record('dependent:notification'))
	const container = document.createElement('div')
	document.body.append(container)
	const root = createRoot(container)
	let mounted = false
	function FirstValueForm({ row }) {
		const [initial] = React.useState(row.name)
		return React.createElement('input', {
			'data-first-value': true,
			value: initial,
			readOnly: true,
		})
	}
	function Screen() {
		const result = useLiveQuery((q) => q.from({ row: rows }))
		const state = useSyncExternalStore(rows.utils.subscribeState, rows.utils.getState)
		// Record every render, including React reads which a layout effect could coalesce.
		const values = (result.data ?? []).map((row) => row.name)
		events.push({
			event: 'react:render',
			at: performance.now() - started,
			status: state.status,
			source: names(rows),
			dependent: names(dependent),
			rendered: values,
		})
		useLayoutEffect(() => {
			mounted = true
			rendered = values
			record('react:commit')
		})
		return React.createElement(
			React.Fragment,
			null,
			React.createElement('main', null, values.join(',')),
			result.data?.[0] ? React.createElement(FirstValueForm, { row: result.data[0] }) : null,
		)
	}
	root.render(React.createElement(Screen))
	async function until(test, label) {
		const deadline = performance.now() + 5000
		while (!(await test())) {
			if (performance.now() > deadline) throw Error(label)
			await pause(1)
		}
	}
	return {
		async seed() {
			await until(
				() => mounted && readState().status === 'live' && rows.toArray[0]?.name === 'saved',
				'seed did not become live',
			)
			const raw = await adapter
			await until(async () => (await raw.entries('A')).length > 0, 'seed did not save')
			online = false
			socket.close()
			await until(() => !rows.utils.getWriteState().online, 'transport did not become offline')
			const reply = rows.mutations.rename({ name: 'predicted' })
			void reply.catch(() => {})
			await Promise.race([
				reply.stored,
				pause(5000).then(() => {
					throw Error('offline write did not store')
				}),
			])
			await until(() => rows.toArray[0]?.name === 'predicted', 'seed prediction missing')
			return { rows: names(rows), pending: rows.utils.getWriteState().pendingCount }
		},
		async restored() {
			await until(
				() => rows.toArray[0]?.name === 'predicted' && rendered[0] === 'predicted',
				'restored prediction missing',
			)
			await pause(20)
			return {
				events,
				rows: names(rows),
				dependent: names(dependent),
				rendered,
				pending: rows.utils.getWriteState().pendingCount,
				dom: container.querySelector('main')?.textContent,
				firstFormValue: container.querySelector('[data-first-value]')?.value,
			}
		},
		async close() {
			root.unmount()
			stopState()
			stopRows.unsubscribe()
			stopDependent.unsubscribe()
			await kit.close()
			await client.close()
			await (await adapter).close()
			container.remove()
		},
	}
}
