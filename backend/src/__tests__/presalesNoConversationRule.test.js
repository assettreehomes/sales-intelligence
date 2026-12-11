/**
 * 11 Dec 2026 — the no-conversation rule must only skip a call when the transcript plainly shows nobody spoke
 * (lead 1048142: an 83 s call with the customer talking was marked "network message" and got no AI call note).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { noConversationByRule, RULE_MAX_SECONDS } from '../services/presalesSplit.js';

describe('noConversationByRule', () => {
    it('skips a plain voicemail, ringing, IVR or network message transcript', () => {
        assert.equal(noConversationByRule('SPEAKERS: 0\n[0:00] [ringing]\n[0:20] [voicemail greeting]').skip_reason, 'voicemail');
        assert.equal(noConversationByRule('SPEAKERS: 0\n[0:00] [ringing]').skip_reason, 'ringing');
        assert.equal(noConversationByRule('SPEAKERS: 0\n[0:01] [IVR or recorded voice: please hold]').skip_reason, 'ivr_or_robot');
        assert.equal(noConversationByRule('SPEAKERS: 0\n[0:00] [network message: the number you are calling is switched off]').skip_reason, 'network_message');
        assert.equal(noConversationByRule('SPEAKERS: 1\n[0:00] [ringing]\n[0:12] AGENT: Hello?').skip_reason, 'ringing');
    });

    it('keeps a normal two-way call', () => {
        assert.equal(noConversationByRule('SPEAKERS: 2\n[0:00] AGENT: Vanakkam sir\n[0:03] PROSPECT: Sollunga'), null);
    });

    it('does not skip when the customer line is written in a form it cannot parse', () => {
        // label with delivery before the colon, a name in brackets, or no label at all
        assert.equal(noConversationByRule('SPEAKERS: 2\n[0:00] AGENT {polite}: Vanakkam sir\n[0:05] PROSPECT {rushed}: Car ready-a?'), null);
        assert.equal(noConversationByRule('SPEAKERS: 2\n[0:00] Agent (Maya): Vanakkam sir\n[0:05] Prospect (Siva): Sari, varen'), null);
        assert.equal(noConversationByRule('[0:00] [caller tune or music]\n[0:20] car ready aana pick up pannalaam\n[0:58] sari'), null);
    });

    it('does not skip when SPEAKERS says two or more people were heard', () => {
        assert.equal(noConversationByRule('SPEAKERS: 2\n[0:00] [network message]'), null);
    });

    it('no longer defaults to network message when nothing names what was heard', () => {
        assert.equal(noConversationByRule('SPEAKERS: 1\n[0:00] [silence]'), null);
        assert.equal(noConversationByRule('SPEAKERS: 1'), null);
    });

    it('picks the reason from markers only, not from words a person said', () => {
        // "busy" spoken by the agent must not make a ringing call a network message
        assert.equal(noConversationByRule('SPEAKERS: 1\n[0:00] [ringing]\n[0:15] AGENT: Hello, busy-aa?').skip_reason, 'ringing');
    });

    it('has a 45 s limit by default', () => {
        assert.equal(RULE_MAX_SECONDS, 45);
    });
});
