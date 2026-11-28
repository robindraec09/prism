// Worker-thread entry: runs one share of the load and posts the raw result to the main thread.
import { parentPort, workerData } from 'node:worker_threads';
import { runLoad, type LoadOptions } from './load.ts';

const result = await runLoad(workerData as LoadOptions, {
  onMeasureStart: () => parentPort?.postMessage({ type: 'measure-start' }),
  onMeasureEnd: () => parentPort?.postMessage({ type: 'measure-end' }),
});
parentPort?.postMessage({ type: 'result', result }, [
  result.latency.counts.buffer,
  result.corrected.counts.buffer,
  result.schedLag.counts.buffer,
] as ArrayBuffer[]);
