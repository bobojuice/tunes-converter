'use strict';
// Worker thread: works out the waveform colours of one WAV off the main thread; terminating it cancels the job.
const { parentPort, workerData } = require('worker_threads');
const { colourWav } = require('./waveColour');

const rgb = colourWav(workerData.file);
parentPort.postMessage(rgb, rgb ? [rgb.buffer] : []);
