'use strict';

const { PassThrough } = require('node:stream');

function createKubeLogStream({ onData, onError }) {
  const output = new PassThrough();
  output.on('data', onData);
  output.on('error', onError);
  output.on('pipe', source => {
    // client-node 2.x pipes its HTTP body without forwarding readable errors.
    source.on('error', error => output.destroy(error));
    output.once('close', () => source.destroy());
  });
  return output;
}

module.exports = { createKubeLogStream };
