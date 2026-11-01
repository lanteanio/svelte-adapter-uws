// Keep the unavailable-source branch deterministic: asking Node for a full
// diagnostic report is unsafe when Windows workers report concurrently.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { readFdLimits } from '../src/runtime/utils/fd-limit.js';

vi.mock('node:fs', () => ({ readFileSync: vi.fn(), readdirSync: vi.fn() }));

const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
let report;
beforeEach(() => {
	readFileSync.mockImplementation(() => { throw new Error('No /proc filesystem'); });
	report = vi.spyOn(process.report, 'getReport').mockReturnValue({
		userLimits: { open_files: { soft: 1024, hard: 65536 } }
	});
});
afterEach(() => {
	Object.defineProperty(process, 'platform', platformDescriptor);
	vi.restoreAllMocks();
});

function platform(value) {
	Object.defineProperty(process, 'platform', { ...platformDescriptor, value });
}

describe('descriptor-limit source selection', () => {
	it.each(['missing', 'malformed'])('does not generate a Windows report when /proc is %s', source => {
		platform('win32');
		if (source === 'malformed') readFileSync.mockReturnValue('Max open files  unknown  unknown  files\n');
		expect(readFdLimits()).toBe(null);
		expect(report).not.toHaveBeenCalled();
	});

	it('uses readable proc limits without generating a report', () => {
		platform('linux');
		readFileSync.mockReturnValue('Max open files  4096  unlimited  files\n');
		expect(readFdLimits()).toEqual({ soft: 4096, hard: Infinity });
		expect(report).not.toHaveBeenCalled();
	});

	it.each(['open_files', 'max_open_files'])('preserves the POSIX report fallback for %s', key => {
		platform('darwin');
		report.mockReturnValue({ userLimits: { [key]: { soft: '2048', hard: 'unlimited' } } });
		expect(readFdLimits()).toEqual({ soft: 2048, hard: Infinity });
		expect(report).toHaveBeenCalledOnce();
	});

	it('returns null when the POSIX report source is unavailable', () => {
		platform('darwin');
		report.mockImplementation(() => { throw new Error('Report unavailable'); });
		expect(readFdLimits()).toBe(null);
		expect(report).toHaveBeenCalledOnce();
	});
});
