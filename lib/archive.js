'use strict';

const fs = require('node:fs');
const { pipeline } = require('node:stream/promises');
const { createZstdDecompress } = require('node:zlib');
const { compact } = require('./log');

// Archived rollouts can expand to many gigabytes. Never inflate a whole file
// into memory, write it to disk, or treat compressed bytes as append offsets.
async function readUsageArchive(file, { includeCwd = false } = {}) {
  if (!createZstdDecompress) throw new Error('Reading .zst archives requires Node.js with Zstd support.');
  const events = [];
  let pending = [];
  let skip = false;
  let bytes = 0;
  let offset = 0;
  function consume(line, complete) {
    if (!skip && !pending.length && line.length >= 100) {
      const prefix = line.toString('utf8', 0, Math.min(line.length, 256));
      skip = /^\s*\{\s*(?:"(?:timestamp|ordinal)"\s*:\s*(?:"[^"]*"|\d+)\s*,\s*)*"type"\s*:\s*"response_item"/.test(prefix);
    }
    if (!skip && !complete && line.length) pending.push(Buffer.from(line));
    if (!complete) return;
    if (!skip) {
      const text = (pending.length ? Buffer.concat([...pending, line]) : line).toString('utf8').trim();
      if (text) {
        let record;
        try { record = JSON.parse(text); }
        catch { throw new Error('Invalid archived JSONL at byte ' + offset + '.'); }
        const event = compact(record, includeCwd);
        if (event) events.push(event);
      }
    }
    pending = [];
    skip = false;
  }
  await pipeline(fs.createReadStream(file, { highWaterMark: 512 * 1024 }),
    createZstdDecompress({ chunkSize: 512 * 1024 }), async stream => {
      for await (const chunk of stream) {
        let start = 0;
        while (start < chunk.length) {
          const newline = chunk.indexOf(10, start);
          consume(chunk.subarray(start, newline < 0 ? chunk.length : newline), newline >= 0);
          if (newline < 0) break;
          start = newline + 1;
          offset = bytes + start;
        }
        bytes += chunk.length;
      }
    });
  if (bytes !== offset) throw new Error('Incomplete archived JSONL at byte ' + offset + '.');
  return { events, bytes };
}

module.exports = { readUsageArchive };
