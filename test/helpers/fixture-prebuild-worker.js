import { parentPort, workerData } from 'node:worker_threads';
import { buildFixtureOnce } from './fixture-build.js';

parentPort.postMessage(workerData.filter(name => !buildFixtureOnce(name)));
