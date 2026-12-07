/**
 * 7 Dec 2026 — the split path must not keep analyses timed after the call ended (Plumbline 5497768c:
 * a 7-second greeting came back as a full 2BHK pitch with a number ask at 1:00).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    callEndLimit, lastTranscriptSecond, transcriptPastEnd, analysisPastEnd, dropAsksPastEnd
} from '../services/presalesSplit.js';

const invented = `SPEAKERS: 2
[0:00] AGENT: Good morning, welcome to Asset Tree Homes.
[0:09] PROSPECT: I am looking for a 2BHK in OMR.
[0:58] PROSPECT: I will plan a site visit.
[1:00] AGENT: Can I get your name and contact number, please?`;

describe('call length checks', () => {
    it('allows +50% or at least +10 s', () => {
        assert.equal(callEndLimit(8), 18);
        assert.equal(callEndLimit(140), 210);
        assert.equal(callEndLimit(null), null);
        assert.equal(callEndLimit(0), null);
    });
    it('reads the last transcript timestamp in any format', () => {
        assert.equal(lastTranscriptSecond(invented), 60);
        assert.equal(lastTranscriptSecond('SPEAKERS: 1\n**[00:01:05]** AGENT: hello'), 65);
        assert.equal(lastTranscriptSecond('SPEAKERS: 1\n[ringing]'), 0);
    });
    it('rejects a transcript that runs past the call (8 s call, transcript to 1:00)', () => {
        assert.match(transcriptPastEnd(invented, 8), /runs to 60s/);
    });
    it('accepts a real transcript, and anything when the length is unknown', () => {
        assert.equal(transcriptPastEnd(invented, 141), null);
        assert.equal(transcriptPastEnd(invented, null), null);
    });
    it('rejects an analysis with a number ask or key moment after the end', () => {
        const ask = { key_moments: [{ start_time_ms: 0 }], number_requests: { detected: true, instances: [{ time: '1:00', start_time_ms: 60000 }] } };
        assert.match(analysisPastEnd(ask, 8), /number ask at 60s/);
        const moment = { key_moments: [{ start_time_ms: 2000 }, { start_time_ms: 58000 }], number_requests: { detected: false, instances: [] } };
        assert.match(analysisPastEnd(moment, 8), /key moment at 58s/);
        assert.equal(analysisPastEnd(moment, 141), null);
    });
    it('uses the m:ss time when start_time_ms is missing', () => {
        assert.match(analysisPastEnd({ key_moments: [{ time: '2:00' }] }, 20), /120s/);
    });
    it('drops only the number asks timed after the end', () => {
        const nr = { detected: true, instances: [{ start_time_ms: 3000, reason: 'a' }, { start_time_ms: 60000, reason: 'b' }] };
        assert.deepEqual(dropAsksPastEnd(nr, 8), { detected: true, instances: [{ start_time_ms: 3000, reason: 'a' }] });
        assert.deepEqual(dropAsksPastEnd({ detected: true, instances: [{ start_time_ms: 60000 }] }, 8), { detected: false, instances: [] });
        assert.equal(dropAsksPastEnd(nr, null), nr);
        assert.equal(dropAsksPastEnd(nr, 141), nr);
    });
});
