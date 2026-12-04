import type { DefaultFunctionArgs } from 'convex/server'
import { convexToJson, type Value } from 'convex/values'
import { canonicalNative } from './querying/shared/native-json'

// oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns -- Internal builder boundary; the owning builder validates and evaluates its handler value.
type Completion = (result: unknown, commit: (result: unknown) => Promise<void>) => Promise<unknown>
const completions = new WeakMap<Function, Completion>()

export function registerBuilderCompletion(builder: Function, complete: Completion): Function {
	completions.set(builder, complete)
	return builder
}

export async function completeBuilderResult(
	builder: Function,
	result: unknown,
	commit: (result: unknown) => Promise<void>,
): Promise<unknown> {
	const complete = completions.get(builder)
	if (complete) return complete(result, commit)
	await commit(result)
	return result
}

// Invocation-local raw arguments survive context copies without becoming context fields.
const rawArguments = new WeakMap<object, { args: DefaultFunctionArgs; canonicalArgs?: string }>()

/* oxlint-disable anti-slop/no-object-parameters -- Internal WeakMap keys are opaque invocation context identities, independent of each host context shape. */
export function captureBuilderArgs(
	ctx: object,
	args: DefaultFunctionArgs,
	snapshot = false,
): void {
	// Snapshot before customization can mutate nested values or rawFunctionArgs.
	let canonicalArgs: string | undefined
	if (snapshot && args._sync !== undefined) {
		const { _sync, ...caller } = args
		// SAFETY: these are native Convex invocation arguments; the encoder validates their values.
		canonicalArgs = canonicalNative(convexToJson(caller as Value))
	}
	rawArguments.set(ctx, { args, canonicalArgs })
}

export function rawBuilderArgs(ctx: object): DefaultFunctionArgs | undefined {
	return rawArguments.get(ctx)?.args
}

export function canonicalBuilderArgs(ctx: object): string | undefined {
	return rawArguments.get(ctx)?.canonicalArgs
}

export function carryBuilderArgs(source: object, target: object): void {
	const args = rawArguments.get(source)
	if (args !== undefined) rawArguments.set(target, args)
}

/* oxlint-enable anti-slop/no-object-parameters */
