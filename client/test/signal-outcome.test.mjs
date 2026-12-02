import test from 'node:test';
import assert from 'node:assert/strict';
import { signalOutcomeView } from '../src/lib/signal-outcome.js';

test('reply management outcomes distinguish settling, applied, and failed review', () => {
  assert.equal(signalOutcomeView({ status: 'management_pending' }).label, 'Management pending');
  assert.equal(signalOutcomeView({ status: 'management_executed' }).label, 'Management applied');
  assert.equal(signalOutcomeView({ status: 'management_failed', needsReview: true }).label, 'Needs Review');
});
