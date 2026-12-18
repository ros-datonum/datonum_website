// Copy and small helpers for the portal's Profile page (board Portal, "Profile"). Pure, so tests/unit covers it;
// src/islands/Profile.ts renders it. Strings marked "not on the board" are new and went through the humanizer.
import { shortDate } from './portalView';
import { FEATURES } from '../config/features';
import type { SessionRow } from './api';

export const COPY = {
  title: 'Profile',
  sub: 'Your details, how you sign in, and which emails you get.',
  details: 'Your details',
  discard: 'Discard',
  save: 'Save',
  name: 'Name',
  company: 'Company',
  email: 'Email',
  change: 'Change',
  changeNote: 'To change it, we send a code to the new address.',
  emails: 'Emails we send you',
  order: { title: 'Order updates', text: 'When an order changes status or needs something from you. Always on.' },
  measurement: { title: 'Measurement results', text: 'When the before and after comparison for a fix is ready.' },
  // W12 (plan 4, humanized): the marketing email setting. On = may get tips and offers; off = opted out.
  product: { title: 'Tips and offers', text: 'Now and then, an email on cutting the AI cost of your workflows, or an offer from us. Unsubscribe any time.' },
  // Batch 4, item 5 (owner decision A1, humanized): whether Brevo may link opens and clicks of our emails to this person.
  activity: {
    title: 'Email activity',
    text: "Let us see when you open our emails and which links you click. We use this to make our emails more useful. It's off until you turn it on. You can turn it off at any time.",
  },
  methods: 'Sign-in methods',
  methodsSub: 'A code sent to your email always works. Add Google or Microsoft for one-click sign-in.',
  connect: 'Connect',
  disconnect: 'Disconnect',
  notConnected: 'Not connected',
  signedIn: 'Where you’re signed in',
  signedInSub: 'A sign-in lasts 30 days on each device.',
  thisDevice: 'this device',
  signOutAll: 'Sign out of all devices',
  delete: 'Delete account',
  // The board says "Removes your scans, reports and n8n connection." The n8n part returns with FEATURES.n8n.
  deleteText: 'Removes your scans and reports. Invoices stay on file, as tax law requires.',
  deleteTextN8n: 'Removes your scans, reports and n8n connection. Invoices stay on file, as tax law requires.',
  // Not on the board.
  newEmail: 'New email',
  sendCode: 'Send code',
  cancel: 'Cancel',
  confirmEmail: 'Confirm email',
  otherEmail: 'Use a different email',
  codeLabel: '6-digit code',
  saved: 'Saved.',
  loadFailed: 'We couldn’t load your profile. Try again in a minute.',
  tryAgain: 'Try again',
  saveFailed: 'We couldn’t save that just now. Try again in a minute.',
  sessionsFailed: 'We couldn’t load your sign-ins just now.',
  unknownDevice: 'Unknown device',
  disconnectFailed: 'We couldn’t disconnect that just now. Try again in a minute.',
  signOutFailed: 'We couldn’t sign you out everywhere just now. Try again in a minute.',
  dialogTitle: 'Delete your account?',
  dialogText: 'We delete your scans, reports and saved workflows, and sign you out on every device. This can’t be undone. Invoices stay on file, as tax law requires.',
  dialogTextN8n: 'We delete your scans, reports, saved workflows and n8n connection, and sign you out on every device. This can’t be undone. Invoices stay on file, as tax law requires.',
  deleteFailed: 'We couldn’t delete your account just now. Try again in a minute.',
  // Not on the board (plan 3, Task 12, R17).
  deleteActiveOrder: 'You have an order in progress, so we can’t delete your account yet. You can delete it once the order is done.',
  deleteClaimWarning: 'You can still claim the payback guarantee on an order. If you delete your account now, you give up that right.',
} as const;

export const PROVIDERS = [
  { id: 'google', name: 'Google' },
  { id: 'microsoft', name: 'Microsoft' },
] as const;
export type ProviderId = (typeof PROVIDERS)[number]['id'];

/** "Connected as ros@acme.io", or "Not connected". */
export function providerLine(identity: { email: string | null } | undefined): string {
  if (!identity) return COPY.notConnected;
  return identity.email ? `Connected as ${identity.email}` : 'Connected';
}

/** "Alicante, Spain · this device" or "Alicante, ES · 2 Dec". */
export function sessionLine(s: Pick<SessionRow, 'place' | 'lastSeen' | 'current'>): string {
  const tail = s.current ? COPY.thisDevice : shortDate(s.lastSeen);
  return s.place ? `${s.place} · ${tail}` : tail;
}

/** Where `/account/profile?error=…` comes from (the provider link callback). Not on the board. */
export function linkError(code: string | null): string | null {
  if (code === 'identity_in_use') return 'That account is already linked to another Datonum account.';
  if (code === 'identity_exists') return 'You already have a sign-in from that provider. Disconnect it first to connect a different account.';
  return null;
}

export type EmailChangeError = 'bad_email' | 'same_email' | 'email_in_use' | 'too_many' | 'mail_failed' | 'wrong_code' | 'expired' | 'network' | 'other';

/** Error lines of the email-change flow. Not on the board. */
export function emailChangeError(kind: EmailChangeError, retryAfter?: number): string {
  switch (kind) {
    case 'bad_email': return 'Enter a valid email address.';
    case 'same_email': return 'That is already your email.';
    case 'email_in_use': return 'That email already has a Datonum account.';
    case 'too_many': return retryAfter && retryAfter > 90 ? `Too many codes. Try again in ${Math.ceil(retryAfter / 60)} minutes.` : 'Too many codes. Try again in a minute.';
    case 'wrong_code': return 'That code doesn’t match. Check the last email we sent.';
    case 'expired': return 'That code has expired. Go back and send a new one.';
    case 'mail_failed': return 'We couldn’t send the code. Try again in a minute.';
    default: return 'We couldn’t do that just now. Try again in a minute.';
  }
}

export function codeSent(email: string): string {
  return `We sent a code to ${email}. Type it here to switch to this address.`;
}

/** The Delete account text: it names the n8n connection only while n8n is on (P12: unit tests inject FEATURES). */
export const deleteText = (features: { n8n: boolean } = FEATURES): string => (features.n8n ? COPY.deleteTextN8n : COPY.deleteText);
/** The delete dialog text, by the same rule. */
export const dialogText = (features: { n8n: boolean } = FEATURES): string => (features.n8n ? COPY.dialogTextN8n : COPY.dialogText);
