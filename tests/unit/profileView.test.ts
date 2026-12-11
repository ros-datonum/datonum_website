import { describe, expect, it } from 'vitest';
import { COPY, emailChangeError, linkError, providerLine, sessionLine } from '../../src/lib/profileView';

describe('profileView', () => {
  it('board copy', () => {
    expect(COPY.order.text).toBe('When an order changes status or needs something from you. Always on.');
    expect(COPY.changeNote).toBe('To change it, we send a code to the new address.');
    expect(COPY.signedIn).toBe('Where you’re signed in');
  });
  it('provider and session lines', () => {
    expect(providerLine(undefined)).toBe('Not connected');
    expect(providerLine({ email: 'ros@acme.io' })).toBe('Connected as ros@acme.io');
    expect(sessionLine({ place: 'Alicante, ES', lastSeen: Date.UTC(2026, 11, 2), current: true })).toBe('Alicante, ES · this device');
    expect(sessionLine({ place: null, lastSeen: Date.UTC(2026, 11, 2), current: false })).toBe('2 Dec');
  });
  it('error lines', () => {
    expect(linkError('identity_in_use')).toMatch(/already linked/);
    expect(linkError('x')).toBeNull();
    expect(emailChangeError('too_many', 600)).toMatch(/10 minutes/);
    expect(emailChangeError('email_in_use')).toMatch(/already has/);
  });
});
