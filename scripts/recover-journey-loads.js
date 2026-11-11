import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { jsonrepair } from 'jsonrepair';
import { JourneyLoadStore } from '../lib/journey-load-state.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const state = JSON.parse(fs.readFileSync(path.join(root, '.service-state.json'), 'utf8'));
const expected = new Map();
for (const meta of [...Object.values(state.activeServices || {}), ...Object.values(state.dormantServices || {})]) {
  if (meta.companyName !== 'The Very Group') continue;
  const group = expected.get(meta.journeyType) || { meta, names: new Set() };
  group.names.add(String(meta.stepName).toLowerCase());
  expected.set(meta.journeyType, group);
}

const recovered = new Map();
let capture = null;
let currentJourney = null;
const markers = [
  ['steps', '[journey-sim] Raw stepsArray:'],
  ['fields', '[journey-sim] ADDITIONALFIELDS DEBUG:'],
  ['sampledFields', '[journey-sim] Simplified additionalFields:'],
];

for await (const line of readline.createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  let entry;
  try { entry = JSON.parse(line); } catch { continue; }
  const message = String(entry.MESSAGE || '');
  const marker = markers.find(([, prefix]) => message.startsWith(prefix));
  if (marker) {
    capture = { kind: marker[0], text: message.slice(marker[1].length).trim() };
    if (marker[0] === 'steps') currentJourney = null;
  } else if (capture) {
    if (message.startsWith('[')) { capture = null; continue; }
    capture.text += '\n' + message;
  }
  if (!capture) continue;
  if (capture.text.length > 200000) { capture = null; continue; }
  let value;
  try {
    value = JSON.parse(capture.text);
  } catch {
    if (capture.kind === 'steps' || message !== '}') continue;
    if (/\[(Array|Object)\]/.test(capture.text)) { capture = null; continue; }
    try { value = JSON.parse(jsonrepair(capture.text)); } catch { continue; }
  }
  const kind = capture.kind;
  capture = null;
  if (kind === 'steps' && Array.isArray(value)) {
    const names = new Set(value.map(step => String(step.stepName || step.name || '').toLowerCase()));
    for (const [journeyType, { meta, names: required }] of expected) {
      if (names.size !== required.size || ![...required].every(name => names.has(name))) continue;
      currentJourney = journeyType;
      if (!recovered.has(journeyType)) {
        recovered.set(journeyType, {
          journey: {
            companyName: meta.companyName,
            journeyType,
            domain: meta.domain,
            industryType: meta.industryType,
            executionEngine: meta.runtime === 'python-langgraph' ? 'agentic' : 'manual',
            steps: value,
          },
          ratePerMinute: meta.runtime === 'python-langgraph' ? 1 : 10,
          recovery: { source: 'systemd-journal', fieldSource: 'not-found' },
        });
      }
    }
  } else if (currentJourney && value && typeof value === 'object') {
    const load = recovered.get(currentJourney);
    const fields = kind === 'fields'
      ? value['req.body.journey?.additionalFields'] || value['req.body.additionalFields']
      : value;
    if (fields && typeof fields === 'object' && Object.keys(fields).length > 0 &&
        (kind === 'fields' || load.recovery.fieldSource === 'not-found')) {
      load.journey.additionalFields = fields;
      load.recovery.fieldSource = kind === 'fields' ? 'original-request-fields' : 'sampled-request-fields';
    }
  }
}

for (const load of recovered.values()) {
  console.log(JSON.stringify({ journey: load.journey.journeyType, mode: load.journey.executionEngine,
    steps: load.journey.steps.length, fields: Object.keys(load.journey.additionalFields || {}).length,
    fieldSource: load.recovery.fieldSource, ratePerMinute: load.ratePerMinute }));
}
const missing = [...expected.keys()].filter(name => !recovered.has(name));
if (missing.length || recovered.size !== 5) {
  console.error('Recovery incomplete:', missing.join(', '), `(${recovered.size}/5 journeys)`);
  process.exitCode = 1;
} else if ([...recovered.values()].some(load => load.recovery.fieldSource === 'not-found')) {
  console.error('Recovery incomplete: business fields missing; registry was not written.');
  process.exitCode = 1;
} else if (process.argv.includes('--apply')) {
  const store = new JourneyLoadStore(path.join(root, '.journey-loads.json'));
  for (const load of recovered.values()) store.upsert(load);
  console.log('Recovered five complete journey loads into the durable registry.');
}