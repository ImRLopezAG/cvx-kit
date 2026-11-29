/** A generation's consumers. A retired generation can never acquire again. */
export function idleLease(idleMs: number, expire: () => void) {
	let leases = 0
	let subscribers = 0
	let retired = false
	let timer: ReturnType<typeof setTimeout> | undefined
	function cancel() {
		if (timer !== undefined) clearTimeout(timer)
		timer = undefined
	}
	function touch() {
		cancel()
		if (!retired && leases === 0 && subscribers === 0) {
			timer = setTimeout(() => {
				timer = undefined
				if (retired || leases || subscribers) return
				retired = true
				expire()
			}, idleMs)
			timer.unref?.()
		}
	}
	touch()
	return {
		get retired() {
			return retired
		},
		touch,
		retain() {
			if (retired) throw new Error('Sync source has been released')
			++leases
			cancel()
			let released = false
			return () => {
				if (released) return
				released = true
				--leases
				touch()
			}
		},
		consumers(count: number) {
			subscribers = count
			touch()
		},
		stop() {
			retired = true
			cancel()
		},
	}
}
