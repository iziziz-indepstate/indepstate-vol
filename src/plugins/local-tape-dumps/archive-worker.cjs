const { parentPort, workerData } = require('node:worker_threads');
const { loadTapeDumpHistory } = require('./main.cjs');

loadTapeDumpHistory(workerData).then(
  (result) => parentPort.postMessage({ result }),
  (error) => parentPort.postMessage({ error: error.message })
);
