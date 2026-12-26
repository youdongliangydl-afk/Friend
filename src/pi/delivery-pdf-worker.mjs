import { parentPort, workerData } from 'node:worker_threads';
import { WorkerMessageHandler } from 'pdfjs-dist/legacy/build/pdf.worker.mjs';

let repaired = false;
let drawingIssue = null;
// The pinned PDF.js build may recover these errors even with stopAtErrors.
// Keep diagnostics in this worker and report just the structural outcome.
console.warn = (message) => {
  if (typeof message !== 'string') return;
  if (message.startsWith('Warning: Indexing all PDF objects') ||
      message.startsWith('Warning: checkLastPage - invalid /Pages tree')) repaired = true;
  if (drawingIssue) return;
  const skipped = /^Warning: Skipping command ([a-zA-Z*'"]{1,8}): expected (\d{1,2}) args, but received (\d{1,2}) args\.$/u.exec(message);
  if (skipped) {
    drawingIssue = { command: skipped[1], expected: Number(skipped[2]), actual: Number(skipped[3]) };
  } else if (message.startsWith('Warning: Skipping command ') ||
      message.startsWith('Warning: Unknown command ') ||
      message.startsWith('Warning: getOperatorList - ignoring ')) {
    drawingIssue = 'skipped';
  }
};

WorkerMessageHandler.initializeFromPort(workerData);
workerData.start();
parentPort.on('message', (message) => {
  if (message !== 'audit') return;
  parentPort.postMessage({ repaired, drawingIssue });
  drawingIssue = null;
});
