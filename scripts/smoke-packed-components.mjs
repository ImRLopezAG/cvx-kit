import { execFileSync, spawn } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { waitForApprovalDecision } from './approval-smoke-wait.mjs'
import {
	assertIsolatedConvexFixture,
	assertLocalConvexState,
	localConvexEnvironment,
} from './convex-smoke-env.mjs'

const installer = process.argv[2] ?? 'bun'
if (installer !== 'bun' && installer !== 'npm') {
	throw new Error('Usage: smoke-packed-components.mjs [bun|npm]')
}

const root = join(import.meta.dirname, '..')
const temporaryRoot = mkdtempSync(join(tmpdir(), 'cvx-kit-smoke-'))
const fixture = join(temporaryRoot, 'fixture')
const packageManifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const packageVersion = packageManifest.version
const tarball = join(temporaryRoot, `cvx-kit-${packageVersion}.tgz`)

function run(command, args, cwd = fixture) {
	return execFileSync(command, args, {
		cwd,
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe'],
		env: localConvexEnvironment(),
	})
}

function runStreaming(command, args, cwd = fixture) {
	execFileSync(command, args, {
		cwd,
		stdio: 'inherit',
		env: localConvexEnvironment(),
	})
}

function runConvex(...args) {
	return run('node', [join(fixture, 'node_modules', 'convex', 'bin', 'main.js'), ...args])
}

function write(relativePath, contents) {
	const path = join(fixture, relativePath)
	writeFileSync(path, contents)
}

function step(label, callback) {
	console.log(`smoke step: ${label}`)
	return callback()
}

const backendReady = 'cvx-kit smoke backend ready'

/**
 * A `convex run` against a stopped local deployment boots a backend for that one
 * call and kills it on exit, so scheduled workflow steps would only advance
 * inside CLI calls and be cut off mid-chain. An app's deployment keeps running;
 * hold one backend up for every runtime check, like the effect and querying smokes.
 */
async function startLocalBackend() {
	const child = spawn(
		'node',
		[
			join(fixture, 'node_modules', 'convex', 'bin', 'main.js'),
			'dev',
			'--once',
			'--typecheck=disable',
			'--tail-logs',
			'always',
			'--start',
			`node -e 'console.log("${backendReady}"); process.stdin.resume().on("end", () => process.exit(0))'`,
		],
		{ cwd: fixture, env: localConvexEnvironment(), stdio: ['pipe', 'pipe', 'pipe'] },
	)
	child.stdin.on('error', () => {})
	let output = ''
	const exited = new Promise((resolve) => child.once('close', (code) => resolve(code)))
	await new Promise((resolve, reject) => {
		const timer = setTimeout(
			() => reject(new Error(`Local backend not ready:\n${output}`)),
			180_000,
		)
		const collect = (chunk) => {
			output += chunk
			if (output.includes(backendReady)) {
				clearTimeout(timer)
				resolve()
			}
		}
		child.stdout.setEncoding('utf8').on('data', collect)
		child.stderr.setEncoding('utf8').on('data', collect)
		void exited.then((code) => {
			clearTimeout(timer)
			reject(new Error(`convex dev exited with ${code} before the backend was ready:\n${output}`))
		})
	})
	return {
		output: () => output,
		/** Closing stdin ends the keepalive, so `convex dev` stops its own backend. */
		async stop() {
			child.stdin.end()
			const forced = setTimeout(() => child.kill('SIGINT'), 30_000)
			const code = await exited
			clearTimeout(forced)
			if (code !== 0) throw new Error(`convex dev exited with ${code}:\n${output}`)
		},
	}
}

/** Component state behind a stuck run: the workflow journal, its workpool and loop. */
function workflowDiagnostics(backend) {
	const tables = {
		'approvals/workflow': ['workflows', 'steps', 'events'],
		'approvals/workflow/workpool': ['internalState', 'pendingStart', 'pendingCompletion', 'work'],
		'approvals/workflow/workpool/batchWorker': ['workers', 'workerState'],
	}
	const sections = []
	for (const [component, names] of Object.entries(tables)) {
		for (const table of names) {
			let rows
			try {
				rows = runConvex('data', table, '--component', component, '--format', 'jsonArray')
			} catch (error) {
				rows = `unreadable: ${error.message}`
			}
			sections.push(`--- ${component}:${table}\n${rows.trim()}`)
		}
	}
	sections.push(`--- function logs (tail)\n${backend.output().slice(-20_000)}`)
	return sections.join('\n')
}

let backend
try {
	run('bun', ['pm', 'pack', '--destination', temporaryRoot, '--ignore-scripts'], root)
	mkdirSync(join(fixture, 'convex'), { recursive: true })
	write(
		'package.json',
		JSON.stringify(
			{
				private: true,
				type: 'module',
				dependencies: {
					'cvx-kit': `file:${tarball}`,
					convex: packageManifest.devDependencies.convex,
					'convex-helpers': packageManifest.devDependencies['convex-helpers'],
				},
				devDependencies: {
					'vite-plus': packageManifest.devDependencies['vite-plus'],
				},
			},
			null,
			2,
		),
	)
	write(
		'packed-test-helper.test.ts',
		`import { describe, expect, it } from 'vite-plus/test'
import { registerApprovals, registerFoundation } from 'cvx-kit/test'

describe('packed cvx-kit test helpers', () => {
  it('registers both compiled component bundles and their discoverable schemas', () => {
    const registrations = []
    const testRuntime = {
      registerComponent(name, schema, modules) {
        registrations.push({ name, schema, modules })
      },
    }

    registerApprovals(testRuntime)
    registerFoundation(testRuntime)

    expect(registrations.map(({ name }) => name)).toEqual(['approvals', 'foundation'])
    expect(Object.keys(registrations[0].schema.tables).sort()).toEqual([
      'approvalDecisions',
      'approvalRuns',
    ])
    expect(Object.keys(registrations[0].modules)).toContain(
      '../dist/components/approvals/health.mjs',
    )
  })
})
`,
	)
	write(
		'convex/convex.config.ts',
		`import { defineApp } from 'convex/server'
import approvals from 'cvx-kit/components/approvals/convex.config'
import foundation from 'cvx-kit/components/foundation/convex.config'

const app = defineApp()
app.use(approvals)
app.use(foundation)
export default app
`,
	)
	write(
		'convex/smoke.ts',
		`import { approvalCallbackArgs } from 'cvx-kit/components/approvals'
import { createFunctionHandle, paginationOptsValidator } from 'convex/server'
import { v } from 'convex/values'
import { components, internal } from './_generated/api'
import { internalMutation, mutation, query } from './_generated/server'

export const applyDecision = internalMutation({
  args: approvalCallbackArgs,
  returns: v.null(),
  handler: (_ctx, input) => {
    if (input.decision?.evidence[0]?.stepKey !== 'releaseDecision') {
      throw new Error('Missing callback decision step key')
    }
    return null
  },
})

export const rejectDecision = internalMutation({
  args: approvalCallbackArgs,
  returns: v.null(),
  handler: () => null,
})

export const health = query({
  args: {},
  returns: v.any(),
  handler: (ctx) => ctx.runQuery(components.approvals.health.check, {}),
})

export const foundationHealth = query({
  args: {},
  returns: v.literal('ready'),
  handler: (ctx) => ctx.runQuery(components.foundation.functions.status, {}),
})

export const start = mutation({
  args: { resourceRef: v.optional(v.string()) },
  returns: v.object({ runId: v.string() }),
  handler: async (ctx, args) => {
    const approvedHandle = await createFunctionHandle(internal.smoke.applyDecision)
    const rejectedHandle = await createFunctionHandle(internal.smoke.rejectDecision)
    return ctx.runMutation(components.approvals.requests.start, {
      scopeRef: 'smoke',
      resourceType: 'release',
      resourceRef: args.resourceRef ?? 'packed-component',
      requester: { actorRef: 'requester', capabilities: [] },
      workflow: {
        schemaVersion: 1,
        compatibilityKey: 'packedSmoke',
        name: 'packedSmoke',
        steps: [
          {
            kind: 'decision',
            key: 'releaseDecision',
            decisions: ['approved', 'rejected'],
            quorum: { kind: 'count', approvals: 1 },
            makerChecker: true,
          },
          {
            kind: 'branch',
            key: 'routeDecision',
            approvedStepKey: 'applyDecision',
            rejectedStepKey: 'rejectDecision',
          },
          {
            kind: 'mutation',
            key: 'applyDecision',
            callback: { kind: 'mutation', handle: approvedHandle, retry: false },
          },
          {
            kind: 'mutation',
            key: 'rejectDecision',
            callback: { kind: 'mutation', handle: rejectedHandle, retry: false },
          },
        ],
      },
    })
  },
})

export const list = query({
  args: {
    paginationOpts: paginationOptsValidator,
    state: v.optional(v.union(v.literal('pending'), v.literal('approved'))),
  },
  returns: v.any(),
  handler: (ctx, args) => ctx.runQuery(components.approvals.requests.list, {
    scopeRef: 'smoke',
    ...args,
  }),
})

export const decide = mutation({
  args: { runId: v.string() },
  returns: v.any(),
  handler: (ctx, args) => ctx.runMutation(components.approvals.decisions.decide, {
    runId: args.runId,
    decision: 'approved',
    actor: { actorRef: 'approver', capabilities: [] },
    compatibilityKey: 'packedSmoke',
  }),
})

export const history = query({
  args: { runId: v.string() },
  returns: v.any(),
  handler: (ctx, args) => ctx.runQuery(components.approvals.decisions.list, args),
})

export const status = query({
  args: { runId: v.string() },
  returns: v.any(),
  handler: (ctx, args) => ctx.runQuery(components.approvals.requests.status, {
    ...args,
    compatibilityKey: 'packedSmoke',
  }),
})
`,
	)

	if (installer === 'bun') {
		copyFileSync(join(root, 'bun.lock'), join(fixture, 'bun.lock'))
	}
	if (installer === 'bun')
		step('install with bun', () => runStreaming('bun', ['install', '--ignore-scripts']))
	else step('install with npm', () => runStreaming('npm', ['install', '--ignore-scripts']))
	if (installer === 'bun')
		step('test helper with bun', () =>
			runStreaming('bunx', ['vp', 'test', 'run', 'packed-test-helper.test.ts']),
		)
	else
		step('test helper with npm', () =>
			runStreaming('npx', ['vp', 'test', 'run', 'packed-test-helper.test.ts']),
		)

	assertIsolatedConvexFixture(fixture)
	backend = await step('deploy Convex fixture and hold its backend', startLocalBackend)
	assertLocalConvexState(fixture)
	const health = JSON.parse(runConvex('run', 'smoke:health'))
	if (health.status !== 'ready' || health.schemaVersion !== 1) {
		throw new Error(`Unexpected approvals health response: ${JSON.stringify(health)}`)
	}
	const foundationHealth = JSON.parse(runConvex('run', 'smoke:foundationHealth'))
	if (foundationHealth !== 'ready') {
		throw new Error(`Unexpected foundation health response: ${JSON.stringify(foundationHealth)}`)
	}
	const { runId } = JSON.parse(runConvex('run', 'smoke:start'))
	const { runId: secondRunId } = JSON.parse(
		runConvex('run', 'smoke:start', JSON.stringify({ resourceRef: 'packed-component-2' })),
	)
	const firstPage = JSON.parse(
		runConvex(
			'run',
			'smoke:list',
			JSON.stringify({
				state: 'pending',
				paginationOpts: { cursor: null, numItems: 1 },
			}),
		),
	)
	if (firstPage.page.length !== 1 || firstPage.page[0]._id !== secondRunId) {
		throw new Error(`Unexpected first approval page: ${JSON.stringify(firstPage)}`)
	}
	const secondPage = JSON.parse(
		runConvex(
			'run',
			'smoke:list',
			JSON.stringify({
				state: 'pending',
				paginationOpts: {
					cursor: firstPage.continueCursor,
					numItems: 10,
				},
			}),
		),
	)
	if (
		secondPage.page.length !== 1 ||
		secondPage.page[0]._id !== runId ||
		secondPage.page[0]._id === firstPage.page[0]._id
	) {
		throw new Error(`Unexpected continuation approval page: ${JSON.stringify(secondPage)}`)
	}

	// start schedules the workflow; a successful start is not decision readiness.
	const readiness = await waitForApprovalDecision(() =>
		JSON.parse(runConvex('run', 'smoke:status', JSON.stringify({ runId }))),
	).catch((error) => {
		throw new Error(`${error.message}\n${workflowDiagnostics(backend)}`)
	})
	console.log(
		`smoke approval decision-ready after ${readiness.elapsedMs} ms (${readiness.polls} polls)`,
	)
	const decision = JSON.parse(runConvex('run', 'smoke:decide', JSON.stringify({ runId })))
	if (decision.state !== 'approved') {
		throw new Error(`Unexpected decision response: ${JSON.stringify(decision)}`)
	}
	const history = JSON.parse(runConvex('run', 'smoke:history', JSON.stringify({ runId })))
	if (history.length !== 1 || history[0].decision !== 'approved') {
		throw new Error(`Unexpected approval history: ${JSON.stringify(history)}`)
	}
	// The callback runs as a scheduled workflow step, so its latency is the backend's, not ours.
	let status
	const completedDeadline = Date.now() + 60_000
	while (Date.now() < completedDeadline) {
		status = JSON.parse(runConvex('run', 'smoke:status', JSON.stringify({ runId })))
		if (status.execution?.type === 'completed') break
		if (['failed', 'canceled'].includes(status.execution?.type)) {
			throw new Error(`Approval callback ended without completing: ${JSON.stringify(status)}`)
		}
		await new Promise((resolve) => setTimeout(resolve, 500))
	}
	if (status?.execution?.type !== 'completed') {
		throw new Error(
			`Approval callback did not complete: ${JSON.stringify(status)}\n${workflowDiagnostics(backend)}`,
		)
	}
	await step('stop local backend', () => {
		const stopping = backend.stop()
		backend = undefined
		return stopping
	})
	console.log(`packed component smoke passed with ${installer}`)
} finally {
	await backend?.stop().catch((error) => console.error(error))
	rmSync(temporaryRoot, { recursive: true, force: true })
}
