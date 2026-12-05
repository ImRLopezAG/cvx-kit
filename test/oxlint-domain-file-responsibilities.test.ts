// @vitest-environment node
import { resolve } from 'node:path'
import { RuleTester } from 'oxlint/plugins-dev'
import { describe, it } from 'vite-plus/test'
import { rules } from '../src/oxlint'

RuleTester.describe = describe
RuleTester.it = it

const tester = new RuleTester({
	cwd: process.cwd(),
	languageOptions: { parserOptions: { lang: 'ts' } },
})

tester.run('domain-file-responsibilities accepts Zod Mini', rules['domain-file-responsibilities'], {
	// Every role for one Zod entry, and every Zod entry for one role.
	valid: [
		...['rules', 'queries', 'schema', 'table', 'contracts', 'constants'].map((role) => [
			role,
			'zod/mini',
		]),
		...['zod', 'zod/v4', 'zod/v4-mini'].map((source) => ['rules', source]),
	].map(([role, source]) => ({
		filename: resolve(`convex/domain/orders/${role}.ts`),
		code: `import * as z from '${source}'; export const name = z.string()`,
	})),
	invalid: [
		{
			filename: resolve('convex/domain/orders/contracts.ts'),
			code: "import client from 'external-service'; export const name = client()",
			errors: [{ messageId: 'ownership' }],
		},
	],
})

tester.run('sync engine schema declarations', rules['domain-file-responsibilities'], {
	valid: [
		"import { syncEngineKTable } from 'cvx-kit/sync/server'; export const syncEngine = syncEngineKTable()",
		"import * as sync from 'cvx-kit/sync/server'; export const syncEngine = sync.syncEngineKTable()",
	].map((code) => ({ filename: resolve('convex/domain/sync/schema.ts'), code })),
	invalid: [
		{
			filename: resolve('convex/domain/sync/schema.ts'),
			code: "import { syncEngine } from 'cvx-kit/sync/server'; export const engine = syncEngine({})",
			errors: [{ messageId: 'ownership' }],
		},
	],
})
