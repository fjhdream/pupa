/**
 * How long the work keeps this thread busy. Unlike a clock, it does not run on
 * while other programs have the CPU.
 */
export function cpuMsOf(work: () => unknown): number {
	const from = process.threadCpuUsage();
	work();
	const { user, system } = process.threadCpuUsage(from);
	return (user + system) / 1000;
}
