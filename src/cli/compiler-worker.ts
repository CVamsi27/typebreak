import { parentPort, workerData } from 'node:worker_threads';
import { checkPackages } from '../core/check.js';

parentPort!.postMessage(checkPackages(...(workerData as Parameters<typeof checkPackages>)));
