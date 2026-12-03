// @vitest-environment jsdom
/* oxlint-disable typescript/no-this-alias -- The controlled transport exposes its SDK-created socket to the test. */
import {
	createElement as h,
	act,
	useMemo,
	useEffect,
	useState,
	lazy,
	Suspense,
	StrictMode,
	Fragment,
} from 'react'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { ConvexProvider, ConvexReactClient, usePaginatedQuery, useQuery } from 'convex/react'
import { useLiveQuery } from '@tanstack/react-db'
import { makeFunctionReference } from 'convex/server'
import { expect, test } from 'vite-plus/test'
import { createKit, memoryAdapter } from '../src/sync'

const sentinel = makeFunctionReference<'query', {}, null>('startup:sentinel')
const notes = makeFunctionReference<
	'query',
	{ recordId: string; paginationOpts: { cursor: string | null; numItems: number } },
	{ page: { _id: string }[]; continueCursor: string; isDone: boolean }
>('notes:list')
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

for (const mode of ['hooks', 'kit'] as const)
	for (const deferredParent of [false, true])
		test(`${mode}: render-created notes, parent args ${deferredParent ? 'after initial commit' : 'in initial commit'}`, async () => {
			let socket!: Socket
			const sent: {
				type: string
				modifications?: { type: string; udfPath?: string; args?: unknown[] }[]
			}[] = []
			class Socket {
				onopen?: () => void
				onmessage?: (event: { data: string }) => void
				onclose?: (event: { code: number; reason: string }) => void
				readyState = 1
				constructor() {
					socket = this
				}
				send(data: string) {
					sent.push(JSON.parse(data))
				}
				close() {
					this.readyState = 3
					queueMicrotask(() => this.onclose?.({ code: 1000, reason: '' }))
				}
			}
			const client = new ConvexReactClient('https://startup.convex.cloud', {
				// SAFETY: this controlled socket supplies the WebSocket methods consumed by Convex.
				webSocketConstructor: Socket as never,
				logger: false,
				unsavedChangesWarning: false,
			})
			const kit = createKit({ client, adapter: memoryAdapter(), auth: false, scope: 'viewer' })
			function Notes({ recordId }: { recordId: string }) {
				const collection = useMemo(
					() =>
						mode === 'kit'
							? kit.collection({
									id: `notes:${recordId}`,
									query: notes,
									args: { recordId },
									pageSize: 20,
								})
							: undefined,
					[recordId],
				)
				if (mode === 'kit') useLiveQuery((q) => q.from({ note: collection! }))
				else usePaginatedQuery(notes, { recordId }, { initialNumItems: 20 })
				return null
			}
			function Parent({ ready }: { ready: boolean }) {
				useQuery(sentinel, {})
				return ready ? h(Notes, { recordId: 'parent-record' }) : null
			}
			const root = createRoot(document.createElement('div'))
			const render = (ready: boolean) =>
				root.render(h(ConvexProvider, { client }, h(Parent, { ready })))
			try {
				await act(async () => {
					flushSync(() => render(!deferredParent))
				})
				socket.onopen?.()
				const first = sent.find((message) => message.type === 'ModifyQuerySet')!
				const firstPaths = first.modifications
					?.filter((mod) => mod.type === 'Add')
					.map((mod) => mod.udfPath)
				console.log(JSON.stringify({ mode, deferredParent, firstPaths }))
				expect(firstPaths).toContain('startup:sentinel')
				if (deferredParent) {
					expect(firstPaths).not.toContain('notes:list')
					await act(async () => {
						flushSync(() => render(true))
					})
				} else expect(firstPaths).toContain('notes:list')
				await expect
					.poll(() =>
						sent
							.flatMap((message) => message.modifications ?? [])
							.some((mod) => mod.udfPath === 'notes:list'),
					)
					.toBe(true)
				const add = sent
					.flatMap((message) => message.modifications ?? [])
					.find((mod) => mod.udfPath === 'notes:list')!
				expect(add.args).toEqual([
					expect.objectContaining({
						recordId: 'parent-record',
						paginationOpts: expect.objectContaining({ cursor: null, numItems: 20 }),
					}),
				])
			} finally {
				await act(async () => root.unmount())
				await kit.close()
				await client.close()
			}
		})

for (const mode of ['hooks', 'kit'] as const)
	for (const strict of [false, true])
		for (const placement of ['child', 'panel'] as const)
			test(`${mode} StrictMode=${strict} suspended ${placement} matches hook subscription placement around unrelated lazy chunk`, async () => {
				let socket!: Socket
				const sent: { type: string; modifications?: { type: string; udfPath?: string }[] }[] = []
				class Socket {
					onopen?: () => void
					onmessage?: (event: { data: string }) => void
					onclose?: (event: { code: number; reason: string }) => void
					readyState = 1
					constructor() {
						socket = this
					}
					send(data: string) {
						sent.push(JSON.parse(data))
					}
					close() {
						this.readyState = 3
						queueMicrotask(() => this.onclose?.({ code: 1000, reason: '' }))
					}
				}
				// SAFETY: the controlled socket supplies the WebSocket methods consumed by Convex.
				const client = new ConvexReactClient('https://startup.convex.cloud', {
					webSocketConstructor: Socket as never,
					logger: false,
					unsavedChangesWarning: false,
				})
				const kit = createKit({ client, adapter: memoryAdapter(), auth: false, scope: null })
				let release!: () => void,
					renders = 0
				const gate = new Promise<{ default: () => null }>((resolve) => {
					release = () => resolve({ default: () => null })
				})
				const Editor = lazy(() => gate)
				function Panel() {
					renders++
					const collection = useMemo(
						() =>
							mode === 'kit'
								? kit.collection({
										id: 'notes:record',
										query: notes,
										args: { recordId: 'record' },
										pageSize: 20,
									})
								: undefined,
						[],
					)
					if (mode === 'kit') useLiveQuery({ query: (q) => q.from({ note: collection! }) })
					else usePaginatedQuery(notes, { recordId: 'record' }, { initialNumItems: 20 })
					return placement === 'child' ? h(Suspense, { fallback: null }, h(Editor)) : h(Editor)
				}
				function App() {
					useQuery(sentinel, {})
					return h(Suspense, { fallback: null }, h(Panel))
				}
				const root = createRoot(document.createElement('div'))
				const paths = () =>
					sent
						.flatMap((message) => message.modifications ?? [])
						.filter((mod) => mod.type === 'Add')
						.map((mod) => mod.udfPath)
				try {
					void kit.setScope('viewer').catch(() => {})
					await act(async () => {
						flushSync(() =>
							root.render(
								h(ConvexProvider, { client }, h(strict ? StrictMode : Fragment, null, h(App))),
							),
						)
					})
					socket.onopen?.()
					expect(paths()).toContain('startup:sentinel')
					console.log(JSON.stringify({ mode, strict, placement, beforeEditor: paths(), renders }))
					if (placement === 'child') expect(paths()).toContain('notes:list')
					else expect(paths()).not.toContain('notes:list')
					await act(async () => {
						release()
						await gate
					})
					await expect.poll(() => paths()).toContain('notes:list')
				} finally {
					release()
					await act(async () => root.unmount())
					await kit.close()
					await client.close()
				}
			})

// Accord's MarkdownEditor uses an effect-loaded module and local state, without
// throwing a promise. Keep its pending editor separate from Suspense placement.
for (const mode of ['hooks', 'kit'] as const)
	for (const strict of [false, true])
		test(`${mode} StrictMode=${strict}: effect-loaded editor does not gate notes subscription`, async () => {
			let socket!: Socket
			const sent: { type: string; modifications?: { type: string; udfPath?: string }[] }[] = []
			class Socket {
				onopen?: () => void
				onmessage?: (event: { data: string }) => void
				onclose?: (event: { code: number; reason: string }) => void
				readyState = 1
				constructor() {
					socket = this
				}
				send(data: string) {
					sent.push(JSON.parse(data))
				}
				close() {
					this.readyState = 3
					queueMicrotask(() => this.onclose?.({ code: 1000, reason: '' }))
				}
			}
			const client = new ConvexReactClient('https://startup.convex.cloud', {
				// SAFETY: the controlled socket supplies the WebSocket methods consumed by Convex.
				webSocketConstructor: Socket as never,
				logger: false,
				unsavedChangesWarning: false,
			})
			const kit = createKit({ client, adapter: memoryAdapter(), auth: false, scope: null })
			let release!: () => void
			const gate = new Promise<{ default: () => null }>((resolve) => {
				release = () => resolve({ default: () => null })
			})
			const editorStates: string[] = []
			function Editor() {
				const [Field, setField] = useState<(() => null) | 'loading'>('loading')
				useEffect(() => {
					let current = true
					void gate.then((module) => {
						if (current) setField(() => module.default)
					})
					return () => {
						current = false
					}
				}, [])
				editorStates.push(Field === 'loading' ? 'loading' : 'ready')
				return Field === 'loading' ? null : h(Field)
			}
			function Panel() {
				const collection = useMemo(
					() =>
						mode === 'kit'
							? kit.collection({
									id: 'notes:record',
									query: notes,
									args: { recordId: 'record' },
									pageSize: 20,
								})
							: undefined,
					[],
				)
				if (mode === 'kit') useLiveQuery({ query: (q) => q.from({ note: collection! }) })
				else usePaginatedQuery(notes, { recordId: 'record' }, { initialNumItems: 20 })
				return h(Editor)
			}
			function App() {
				useQuery(sentinel, {})
				return h(Panel)
			}
			const root = createRoot(document.createElement('div'))
			const adds = () =>
				sent.flatMap((message) => message.modifications ?? []).filter((mod) => mod.type === 'Add')
			try {
				void kit.setScope('viewer').catch(() => {})
				await act(async () => {
					flushSync(() =>
						root.render(
							h(ConvexProvider, { client }, h(strict ? StrictMode : Fragment, null, h(App))),
						),
					)
				})
				socket.onopen?.()
				const first = sent.find((message) => message.type === 'ModifyQuerySet')!
				expect(
					first.modifications?.filter((mod) => mod.type === 'Add').map((mod) => mod.udfPath),
				).toEqual(expect.arrayContaining(['startup:sentinel', 'notes:list']))
				expect(editorStates).toContain('loading')
				expect(editorStates).not.toContain('ready')
				const before = adds().filter((mod) => mod.udfPath === 'notes:list').length
				await act(async () => {
					release()
					await gate
				})
				expect(editorStates).toContain('ready')
				expect(adds().filter((mod) => mod.udfPath === 'notes:list')).toHaveLength(before)
			} finally {
				release()
				await act(async () => root.unmount())
				await kit.close()
				await client.close()
			}
		})
