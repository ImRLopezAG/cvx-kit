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
