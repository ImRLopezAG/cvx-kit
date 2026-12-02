// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const root = fileURLToPath(new URL('../', import.meta.url))

/** A fresh module graph prevents legacy imports in other tests from hiding installation. */
function isolated(script: string): void {
	const result = spawnSync('bun', ['--no-env-file', '-e', script], {
		cwd: root,
		encoding: 'utf8',
	})
	expect(result.error).toBeUndefined()
	expect(result.status, result.stderr || result.stdout).toBe(0)
}

const setup = `
import assert from 'node:assert/strict';
import { k } from './src/k.ts';
import { KSchema } from './src/k/schema.ts';
const before = Object.getOwnPropertyDescriptor(KSchema.prototype, 'toZod');
const schema = k.string();
`

describe('pure Zod entries and explicit installation', () => {
	it('keeps the core method stub while converting structure and id metadata', () => {
		isolated(`${setup}
const { toZod, kZodIds } = await import('./src/zod-core.ts');
assert.deepEqual(Object.getOwnPropertyDescriptor(KSchema.prototype, 'toZod'), before);
assert.throws(() => schema.toZod(), {
  message: "k: .toZod() needs the Zod interop entry; add \`import 'cvx-kit/zod'\` first",
});
const task = k.object({ name: k.string().trim().min(1), owner: k.id('users') });
assert.deepEqual(toZod(task).parse({ name: ' hi ', owner: 'u1' }), { name: 'hi', owner: 'u1' });
assert.equal(toZod(task).safeParse({ name: '', owner: 'u1' }).success, false);
assert.deepEqual(kZodIds.get(toZod(k.id('users'))), { tableName: 'users' });
`)
	})

	it('imports the installer without installing and keeps method identity across repeated calls', () => {
		isolated(`${setup}
const installer = await import('./src/zod-install.ts');
assert.deepEqual(Object.keys(installer), ['installZod']);
assert.deepEqual(Object.getOwnPropertyDescriptor(KSchema.prototype, 'toZod'), before);
assert.throws(() => schema.toZod(), {
  message: "k: .toZod() needs the Zod interop entry; add \`import 'cvx-kit/zod'\` first",
});
installer.installZod();
const installed = Object.getOwnPropertyDescriptor(KSchema.prototype, 'toZod');
assert.notEqual(installed.value, before.value);
assert.equal(schema.toZod().parse('ok'), 'ok');
assert.equal('optional' in schema.toZod(), false);
installer.installZod();
assert.deepEqual(Object.getOwnPropertyDescriptor(KSchema.prototype, 'toZod'), installed);
const legacy = await import('./src/zod.ts');
assert.deepEqual(Object.getOwnPropertyDescriptor(KSchema.prototype, 'toZod'), installed);
assert.equal(k.string().toZod().parse('new'), 'new');
assert.equal(legacy.toZod(schema).parse('legacy'), 'legacy');
`)
	})

	it('shares Mini converter, bridge and registry identities with legacy', () => {
		isolated(`${setup}
const core = await import('./src/zod-core.ts');
const converted = core.toZod(k.id('users'));
const legacy = await import('./src/zod.ts');
assert.equal(legacy.toZod, core.toZod);
assert.equal(legacy.toZodWithFactory, core.toZodWithFactory);
assert.equal(legacy.kZodIds, core.kZodIds);
assert.deepEqual(legacy.kZodIds.get(converted), { tableName: 'users' });
assert.deepEqual(core.kZodIds.get(k.id('teams').toZod()), { tableName: 'teams' });
`)
	})

	it('keeps classic core pure with classic methods and the shared registry', () => {
		isolated(`${setup}
const mini = await import('./src/zod-core.ts');
const classic = await import('./src/zod-classic-core.ts');
assert.deepEqual(Object.getOwnPropertyDescriptor(KSchema.prototype, 'toZod'), before);
assert.throws(() => schema.toZod(), {
  message: "k: .toZod() needs the Zod interop entry; add \`import 'cvx-kit/zod'\` first",
});
assert.equal(classic.toZod(schema).optional().parse(undefined), undefined);
assert.equal(classic.kZodIds, mini.kZodIds);
assert.deepEqual(mini.kZodIds.get(classic.toZod(k.id('teams'))), { tableName: 'teams' });
`)
	})

	it('preserves legacy classic named conversion and its transitive Mini installation', () => {
		isolated(`${setup}
const core = await import('./src/zod-classic-core.ts');
const legacy = await import('./src/zod-classic.ts');
assert.equal(legacy.toZod, core.toZod);
assert.equal(legacy.toZod(schema).optional().parse(undefined), undefined);
assert.equal('optional' in schema.toZod(), false);
assert.equal(schema.toZod().parse('ok'), 'ok');
`)
	})

	it('preserves the deprecated namespace overload and factory bridge on core', () => {
		isolated(`${setup}
const { z } = await import('zod');
const { toZod, toZodWithFactory } = await import('./src/zod-core.ts');
assert.equal(toZod(schema, { zod: z }).optional().parse(undefined), undefined);
assert.equal(toZodWithFactory(schema, z).optional().parse(undefined), undefined);
assert.equal('optional' in toZod(schema, undefined), false);
`)
	})
})
