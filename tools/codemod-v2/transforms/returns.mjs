// Informational `return-unprojected`. v1 parsed a handler's result through `returns` and
// stripped extra fields; in 2.x Convex validates it and rejects them. This marks each return
// path of a function definition that declares `returns` and visibly hands back a database
// document or a spread instead of an object of explicit fields. It rewrites nothing.
//
// A function definition is the shape `getters.mjs` uses: an object literal passed to a call
// with a `handler` property, here also with `returns`. So plain query/mutation/action, custom
// builders and kit and Effect API builders are covered alike. The handler is a function
// expression or method, a local function it names, or the function arguments of a wrapper call
// (`Effect.fn(function* …)`, `withUser(async (ctx) => …)`).
//
// A returned value is flagged when, after `await`, `yield*` and type assertions, it is:
// - an object literal with a spread whose argument is not an object literal of explicit fields,
//   a projection call (`pick`, `project*`, `to*Dto`, `toPublic*`) or a local constant of either;
// - a document read: `<…>db.get(…)`, or `.first()`, `.unique()`, `.collect()`, `.take(…)`,
//   `.paginate(…)` on a chain through `db` or a `.query(…)` call;
// - `Object.assign(…)`;
// - `.filter(…)`/`.slice(…)` of a flagged value, or `.map(callback)` whose callback returns one;
// - an identifier whose `const`/`let`/`var` initialiser is flagged;
// - either branch of `?:`, `??`, `||`, `&&`, an array element, or a function argument of an
//   `Effect.*(…)` call (`Effect.gen`, `Effect.promise`) that returns one.
// Every other call, including `toPublicDto(row)`, is treated as a projection.
import { chainOf, resolveBinding, unwrap, walk } from './ast.mjs'
import { isFunctionDefinition } from './getters.mjs'
import { addNote } from './sites.mjs'

const CODE = 'return-unprojected'
const DOCUMENT_READS = new Set(['first', 'unique', 'collect', 'take', 'paginate'])
const ELEMENT_PRESERVING = new Set(['filter', 'slice'])
const PROJECTION = /^(?:pick|project\w*|to\w*(?:Dto|DTO)|toPublic\w*)$/
const FUNCTIONS = new Set(['ArrowFunctionExpression', 'FunctionExpression', 'FunctionDeclaration'])

function keyName(property) {
	if (property.type !== 'Property' || property.computed) return null
	return property.key.type === 'Identifier' ? property.key.name : String(property.key.value)
}

/** Informational only: a failure here must never fail the file or the run. */
export function checkReturnWidth(ctx, unit) {
	try {
		reportReturnWidth(ctx, unit)
	} catch {
		// Leave the file as the other transforms report it.
	}
}

function reportReturnWidth(ctx, unit) {
	walk(unit.node, (node, parent) => {
		if (!isFunctionDefinition(node, parent)) return
		const returns = node.properties.find((property) => keyName(property) === 'returns')
		const handler = node.properties.find((property) => keyName(property) === 'handler')
		if (!returns || !handler || declaresAny(ctx, returns)) return
		for (const fn of handlerFunctions(ctx, handler.value))
			for (const returned of returnedValues(ctx, fn))
				if (widens(ctx, returned, new Set())) addNote(ctx, unit, returned, CODE)
	})
}

/** `returns: v.any()` / `k.any()` accepts any value, so nothing can be too wide. */
function declaresAny(ctx, property) {
	const value = unwrap(
		property.kind === 'get' ? returnedValues(ctx, property.value)[0] : property.value,
	)
	return (
		value?.type === 'CallExpression' &&
		value.callee.type === 'MemberExpression' &&
		!value.callee.computed &&
		value.callee.property.name === 'any'
	)
}

function handlerFunctions(ctx, expression, seen = new Set()) {
	const node = unwrap(expression)
	// A self-referential alias (`const a = b; const b = a`) must not recurse forever.
	if (!node || seen.has(node)) return []
	seen.add(node)
	if (FUNCTIONS.has(node.type)) return [node]
	if (node.type === 'CallExpression')
		return node.arguments.filter((argument) => FUNCTIONS.has(unwrap(argument)?.type)).map(unwrap)
	if (node.type !== 'Identifier') return []
	const binding = resolveBinding(node, ctx.parents)
	if (binding?.kind === 'function') return [binding.node]
	if (binding?.init && binding.path?.length === 0 && binding.kind === 'const')
		return handlerFunctions(ctx, binding.init, seen)
	return []
}

/** The expression body, or the arguments of the `return` statements this function owns. */
function returnedValues(ctx, fn) {
	if (!fn || !FUNCTIONS.has(fn.type)) return []
	if (fn.body.type !== 'BlockStatement') return [fn.body]
	const values = []
	walk(fn.body, (node) => {
		if (node.type !== 'ReturnStatement' || !node.argument) return
		let owner = ctx.parents.get(node)
		while (owner && !FUNCTIONS.has(owner.type)) owner = ctx.parents.get(owner)
		if (owner === fn) values.push(node.argument)
	})
	return values
}

function widens(ctx, expression, seen) {
	const node = unwrap(expression)
	if (!node || seen.has(node)) return false
	seen.add(node)
	switch (node.type) {
		case 'AwaitExpression':
			return widens(ctx, node.argument, seen)
		case 'YieldExpression':
			return node.delegate && widens(ctx, node.argument, seen)
		case 'ConditionalExpression':
			return widens(ctx, node.consequent, seen) || widens(ctx, node.alternate, seen)
		case 'LogicalExpression':
			return widens(ctx, node.left, seen) || widens(ctx, node.right, seen)
		case 'SequenceExpression':
			return widens(ctx, node.expressions.at(-1), seen)
		case 'ArrayExpression':
			return node.elements.some((element) =>
				widens(ctx, element?.type === 'SpreadElement' ? element.argument : element, seen),
			)
		case 'ObjectExpression':
			return node.properties.some(
				(property) => property.type === 'SpreadElement' && !explicitSpread(ctx, property.argument),
			)
		case 'Identifier': {
			const binding = resolveBinding(node, ctx.parents)
			if (!['const', 'let', 'var'].includes(binding?.kind) || !binding.init) return false
			return binding.path?.length === 0 && widens(ctx, binding.init, seen)
		}
		case 'CallExpression':
			return widensCall(ctx, node, seen)
		default:
			return false
	}
}

function widensCall(ctx, call, seen) {
	const callee = unwrap(call.callee)
	if (callee.type !== 'MemberExpression' || callee.computed) return false
	const name = callee.property.name
	const object = unwrap(callee.object)
	if (object.type === 'Identifier' && object.name === 'Object') return name === 'assign'
	if (object.type === 'Identifier' && object.name === 'Effect')
		return call.arguments.some((argument) =>
			returnedValues(ctx, unwrap(argument)).some((value) => widens(ctx, value, seen)),
		)
	if (DOCUMENT_READS.has(name)) return readsDatabase(ctx, object, true)
	if (name === 'get') return readsDatabase(ctx, object, false)
	if (ELEMENT_PRESERVING.has(name)) return widens(ctx, object, seen)
	if (name === 'map')
		return returnedValues(ctx, unwrap(call.arguments[0])).some((value) => widens(ctx, value, seen))
	return false
}

/**
 * A receiver on Convex's database: `db`, `ctx.db`, `ctx.db.system`, or with `query` a chain through
 * a `.query(…)` call (`paginator(ctx.db, schema).query('t')`), followed through local constants.
 * The kit's querying engine (`querying(ctx).tasks.paginate()`) projects, so it does not count.
 */
function readsDatabase(ctx, object, query, seen = new Set()) {
	const { root, steps } = chainOf(unwrap(object))
	if (
		steps.some(
			(step, index) =>
				step.kind === 'member' &&
				(step.name === 'db' ||
					(query && step.name === 'query' && steps[index + 1]?.kind === 'call')),
		)
	)
		return true
	if (root.type !== 'Identifier' || seen.has(root)) return false
	if (root.name === 'db') return true
	seen.add(root)
	const binding = resolveBinding(root, ctx.parents)
	const init = unwrap(binding?.init)
	return (
		binding?.kind === 'const' &&
		binding.path?.length === 0 &&
		Boolean(init) &&
		readsDatabase(ctx, init.type === 'AwaitExpression' ? init.argument : init, query, seen)
	)
}

/** A spread that adds only fields written out here or chosen by a projection. */
function explicitSpread(ctx, expression, seen = new Set()) {
	const node = unwrap(expression)
	if (!node || seen.has(node)) return false
	seen.add(node)
	switch (node.type) {
		case 'ObjectExpression':
			return node.properties.every(
				(property) =>
					property.type !== 'SpreadElement' || explicitSpread(ctx, property.argument, seen),
			)
		case 'ConditionalExpression':
			return explicitSpread(ctx, node.consequent, seen) && explicitSpread(ctx, node.alternate, seen)
		case 'LogicalExpression':
			return (
				(node.operator === '&&' || explicitSpread(ctx, node.left, seen)) &&
				explicitSpread(ctx, node.right, seen)
			)
		case 'CallExpression': {
			const callee = unwrap(node.callee)
			const name =
				callee.type === 'Identifier'
					? callee.name
					: callee.type === 'MemberExpression' && !callee.computed
						? callee.property.name
						: null
			return name !== null && PROJECTION.test(name)
		}
		case 'Identifier': {
			const binding = resolveBinding(node, ctx.parents)
			return (
				binding?.kind === 'const' &&
				binding.path?.length === 0 &&
				Boolean(binding.init) &&
				explicitSpread(ctx, binding.init, seen)
			)
		}
		default:
			return false
	}
}
