// What a message costs as JSON and as a compressed frame, in instructions: the
// two pieces of work that no server can leave out. Writes work/constants.json.

import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';

const here = path.dirname(fileURLToPath(import.meta.url));

/** @type {Record<string, (bytes: number, rounds: number) => void>} */
const work = {
	none() {},
	json(bytes, rounds) {
		const text = JSON.stringify({ op: 'publish', n: '00000001', t: '0000000000000001', p: 'x'.repeat(Math.max(1, bytes - 60)) });
		let length = 0;
		for (let i = 0; i < rounds; i++) length += JSON.stringify(JSON.parse(text)).length;
		if (length === 0) throw new Error('nothing');
	},
	deflate(bytes, rounds) {
		const text = Buffer.from(JSON.stringify({ topic: 'bench', event: 'message', data: { n: '00000001', p: 'x'.repeat(bytes) } }));
		for (let i = 0; i < rounds; i++) deflateRawSync(text);
	}
};

if (process.argv[2] !== undefined) work[process.argv[2]](Number(process.argv[3]), Number(process.argv[4]));
else {
	/** @param {string} name @param {number} bytes @param {number} rounds */
	const count = (name, bytes, rounds) => {
		const output = execFileSync('sh', ['-c', `perf stat -x ';' -e instructions "${process.execPath}" "${fileURLToPath(import.meta.url)}" ${name} ${bytes} ${rounds} 2>&1`], { encoding: 'utf8' });
		return Number(output.split(';')[0]);
	};
	/** @param {string} name @param {number} bytes @param {number} rounds */
	const each = (name, bytes, rounds) => (count(name, bytes, rounds * 2) - count(name, bytes, rounds)) / rounds;
	const constants = {
		json: [100, 1024, 10_240].map((bytes) => [bytes, Math.round(each('json', bytes, 200_000))]),
		deflate: [1024].map((bytes) => [bytes, Math.round(each('deflate', bytes, 20_000))])
	};
	mkdirSync(path.join(here, 'work'), { recursive: true });
	writeFileSync(path.join(here, 'work', 'constants.json'), JSON.stringify(constants));
	console.log(constants);
}
