/**
 * #1958 slice 4 — public sign-up, e-mail verification, owner approval of
 * GENERIC schools, and the provisioning result. Storage and rules:
 * docs/architecture/signup-billing-storage.md.
 *
 * Rule (owner, 2026-12-16): nothing is provisioned until the e-mail is
 * verified. `createSignup` writes only SIGNUP#, LOCK#email and RATE# rows. The
 * school lock, the trial counter and the SignupApproved event come only from
 * `verifyEmail` (PABSON) or `approveSignup` (GENERIC), and the tenant id is assigned later by the provisioner.
 */
import { createHash } from 'crypto';
import { GetCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { trialPlanRow } from '../plan-rows';

export const SIGNUP_EVENT_SOURCE = 'edforge.signup';
export const SIGNUP_APPROVED_DETAIL_TYPE = 'SignupApproved';
export const TRIAL_DAYS = 60;
export const IP_LIMIT_PER_HOUR = 5;
export const EMAIL_LIMIT_PER_DAY = 3;
const VERIFY_TTL_HOURS = 24;
/** How long the e-mail lock row is kept so an expired link can be sent again. A new sign-up may take it over after VERIFY_TTL_HOURS. */
const RESEND_DAYS = 7;
const TERMINAL_TTL_DAYS = 30;
const HOUR = 3600;

export type Archetype = 'PABSON' | 'GENERIC';
export type SignupStatus = 'pending_verify' | 'pending_approval' | 'approved' | 'provisioned' | 'failed' | 'rejected';

export interface SignupInput {
  schoolName: string;
  email: string;
  /** From an earlier answer in the same browser: that sign-up's link stops working. */
  changeKey?: string;
  country?: string;
  /** Defaults to GENERIC. */
  archetype?: Archetype;
  emisSchoolCode?: string;
  captchaToken: string;
  ip: string;
  /** The person ticked "I accept the terms"; the server records when. */
  acceptTerms?: boolean;
  /** The version of the terms the page showed; one of ACCEPTED_TERMS_VERSIONS. */
  termsVersion?: string;
}

/** Terms versions a sign-up may accept. Add the new one here when the terms change, before the page shows it. */
export const ACCEPTED_TERMS_VERSIONS: readonly string[] = ['2026-12-v1'];

/**
 * The network an IP belongs to, not the address: IPv4 to /24, IPv6 to /48.
 * Enough to show the consent came from the sign-up request, without keeping the
 * person's own address.
 */
export function ipPrefix(ip: string): string {
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.\d{1,3}$/.exec(ip);
  if (v4) return `${v4[1]}.${v4[2]}.${v4[3]}.0/24`;
  if (ip.includes(':')) {
    const [head] = ip.split('::');
    const groups = head.split(':').filter(Boolean);
    const full = ip.includes('::') ? [...groups, '0', '0', '0'] : ip.split(':');
    return `${full.slice(0, 3).map((g) => g.toLowerCase()).join(':')}::/48`;
  }
  return 'unknown';
}

export interface SignupApprovedDetail {
  signupId: string;
  tenantName: string;
  email: string;
  country?: string;
  archetype: Archetype;
}

export interface SignupDeps {
  ddb: { send(command: unknown): Promise<any> };
  table: string;
  now(): Date;
  newId(): string;
  newToken(): string;
  verifyCaptcha(token: string, ip: string): Promise<boolean>;
  isDisposableDomain(domain: string): boolean;
  sendVerification(email: string, signupId: string, token: string, schoolName: string): Promise<void>;
  emitApproved(detail: SignupApprovedDetail): Promise<void>;
  log?(message: string): void;
}

export class SignupError extends Error {
  constructor(public readonly code: 'INVALID' | 'CAPTCHA' | 'RATE_LIMITED' | 'INVALID_TOKEN' | 'EXPIRED' | 'SCHOOL_TAKEN' | 'AT_CAPACITY' | 'NOT_FOUND', message: string, public readonly retryAfterSeconds?: number) {
    super(message);
  }
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const epoch = (d: Date) => Math.floor(d.getTime() / 1000);
export const normalizeEmail = (e: string) => e.trim().toLowerCase();
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const EMIS = /^[A-Z0-9-]{3,20}$/;

function validate(input: SignupInput, deps: SignupDeps): { email: string; country?: string; archetype: Archetype; emis?: string; termsVersion: string } {
  const email = normalizeEmail(input.email ?? '');
  if (!EMAIL.test(email) || email.length > 254) throw new SignupError('INVALID', 'A valid e-mail is required');
  if (deps.isDisposableDomain(email.split('@')[1])) throw new SignupError('INVALID', 'Use your school e-mail address');
  const name = (input.schoolName ?? '').trim();
  if (name.length < 2 || name.length > 120) throw new SignupError('INVALID', 'School name is required');
  const country = input.country || undefined;
  if (country && !/^[A-Z]{3}$/.test(country)) throw new SignupError('INVALID', 'Country must be an ISO 3166 alpha-3 code');
  const archetype = input.archetype || 'GENERIC';
  if (archetype !== 'PABSON' && archetype !== 'GENERIC') throw new SignupError('INVALID', 'Unknown school type');
  // The lock key is the school's identity: one canonical form, or ab-123 and AB-123 would be two schools.
  const emis = archetype === 'PABSON' ? (input.emisSchoolCode ?? '').trim().toUpperCase() : undefined;
  if (archetype === 'PABSON' && !EMIS.test(emis ?? '')) {
    throw new SignupError('INVALID', 'The school IEMIS code is required');
  }
  if (input.acceptTerms !== true) throw new SignupError('INVALID', 'Accept the terms to sign up');
  const termsVersion = String(input.termsVersion ?? '');
  if (!ACCEPTED_TERMS_VERSIONS.includes(termsVersion)) throw new SignupError('INVALID', 'These terms are out of date; reload the page');
  return { email, country, archetype, emis, termsVersion };
}

async function bump(deps: SignupDeps, pk: string, limit: number, ttl: number, windowSeconds: number): Promise<void> {
  try {
    await deps.ddb.send(new UpdateCommand({
      TableName: deps.table,
      Key: { pk, sk: 'COUNT' },
      UpdateExpression: 'ADD #c :one SET #ttl = if_not_exists(#ttl, :ttl)',
      ConditionExpression: 'attribute_not_exists(#c) OR #c < :limit',
      ExpressionAttributeNames: { '#c': 'count', '#ttl': 'ttl' },
      ExpressionAttributeValues: { ':one': 1, ':limit': limit, ':ttl': ttl },
    }));
  } catch (e) {
    if ((e as { name?: string }).name === 'ConditionalCheckFailedException') {
      const retryAfter = windowSeconds - (epoch(deps.now()) % windowSeconds);
      throw new SignupError('RATE_LIMITED', 'Too many sign-up attempts, try again later', retryAfter);
    }
    throw e;
  }
}

/** Sign-ups and resends share these counters, so a resend cannot get round the limits. */
async function countAttempt(deps: SignupDeps, ip: string, emailHash: string, now: Date): Promise<void> {
  const day = now.toISOString().slice(0, 10);
  const hour = now.toISOString().slice(0, 13);
  await bump(deps, `RATE#ip#${sha256(ip)}#${hour}`, IP_LIMIT_PER_HOUR, epoch(now) + 2 * HOUR, HOUR);
  await bump(deps, `RATE#email#${emailHash}#${day}`, EMAIL_LIMIT_PER_DAY, epoch(now) + 48 * HOUR, 24 * HOUR);
}

/** Whether every live-trial slot is in use. A platform with no cap row, or a failed read, does not count as full. */
async function trialsFull(deps: SignupDeps): Promise<boolean> {
  try {
    const caps = (await deps.ddb.send(new GetCommand({ TableName: deps.table, Key: { pk: 'PLATFORM#CAPS', sk: 'TRIALS' } }))).Item;
    return caps?.trialCap !== undefined && (caps.trials ?? 0) >= caps.trialCap;
  } catch (e) {
    deps.log?.(`Sign-up: the trial cap could not be read (${(e as Error).name})`);
    return false;
  }
}

/**
 * Ends the link of an earlier, still unverified sign-up from the same browser, for "change e-mail". The key was given
 * only to whoever sent that form, so knowing an address is not enough to cancel its link. A wrong or old key does
 * nothing, and the answer never says which.
 */
async function retireEarlier(changeKey: string, deps: SignupDeps): Promise<void> {
  const [signupId, secret] = changeKey.split('.');
  if (!signupId || !secret) return;
  const key = { pk: `SIGNUP#${signupId}`, sk: 'REQUEST' };
  const req = (await deps.ddb.send(new GetCommand({ TableName: deps.table, Key: key }))).Item;
  if (req?.status !== 'pending_verify' || req.changeHash !== sha256(secret)) return;
  try {
    await deps.ddb.send(new UpdateCommand({
      TableName: deps.table, Key: key, ConditionExpression: '#s = :pending AND changeHash = :c',
      UpdateExpression: 'SET tokenHash = :gone, replacedAt = :at REMOVE changeHash',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: { ':pending': 'pending_verify', ':c': sha256(secret), ':gone': 'replaced', ':at': deps.now().toISOString() },
    }));
    // Free the earlier address, so going back to it sends a new link.
    await deps.ddb.send(new UpdateCommand({
      TableName: deps.table, Key: { pk: `LOCK#email#${sha256(req.contactEmail)}`, sk: 'LOCK' }, ConditionExpression: 'signupId = :id',
      UpdateExpression: 'SET holdUntil = :zero', ExpressionAttributeValues: { ':id': signupId, ':zero': 0 },
    }));
  } catch (e) {
    if ((e as { name?: string }).name !== 'ConditionalCheckFailedException') throw e;
  }
}

/** Always answers the same way for a repeated e-mail, so the form cannot be used to find registered addresses. */
export async function createSignup(input: SignupInput, deps: SignupDeps): Promise<Accepted> {
  const { email, country, archetype, emis, termsVersion } = validate(input, deps);
  if (!(await deps.verifyCaptcha(input.captchaToken, input.ip))) throw new SignupError('CAPTCHA', 'Could not verify you are human');

  const now = deps.now();
  const emailHash = sha256(email);
  await countAttempt(deps, input.ip, emailHash, now);

  if (input.changeKey) await retireEarlier(input.changeKey, deps);

  const signupId = deps.newId();
  const token = deps.newToken();
  const changeSecret = deps.newToken();
  // Given back whether or not a request was stored, so it says nothing about the address.
  const changeKey = `${signupId}.${changeSecret}`;
  const createdAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + VERIFY_TTL_HOURS * HOUR * 1000).toISOString();
  try {
    await deps.ddb.send(new TransactWriteCommand({
      TransactItems: [
        // Held for the verify window only (holdUntil): a link that was missed or expired must not block signing up again.
        // The row itself stays longer so resend can find the request. DynamoDB deletes expired items lazily, so an
        // expired lock is also taken over here. Verification removes both times.
        { Put: { TableName: deps.table, ConditionExpression: 'attribute_not_exists(pk) OR #ttl < :now OR holdUntil < :now', ExpressionAttributeNames: { '#ttl': 'ttl' }, ExpressionAttributeValues: { ':now': epoch(now) },
          Item: { pk: `LOCK#email#${emailHash}`, sk: 'LOCK', signupId, holdUntil: epoch(now) + VERIFY_TTL_HOURS * HOUR, ttl: epoch(now) + RESEND_DAYS * 24 * HOUR } } },
        { Put: { TableName: deps.table, Item: {
          pk: `SIGNUP#${signupId}`, sk: 'REQUEST', status: 'pending_verify', gsi1pk: 'SIGNUP#pending_verify', gsi1sk: `${createdAt}#${signupId}`,
          schoolName: input.schoolName.trim(), contactEmail: email, ...(country ? { country } : {}), archetype,
          ...(emis ? { emisSchoolCode: emis } : {}), createdAt,
          termsVersion, termsAcceptedAt: createdAt, termsIpPrefix: ipPrefix(input.ip), tokenHash: sha256(token), changeHash: sha256(changeSecret),
          ttl: epoch(now) + 30 * 24 * HOUR,
        } } },
        { Put: { TableName: deps.table, Item: { pk: `SIGNUP#${signupId}`, sk: `VERIFY#${sha256(token)}`, expiresAt, ttl: epoch(now) + VERIFY_TTL_HOURS * HOUR } } },
      ],
    }));
  } catch (e) {
    if ((e as { name?: string }).name !== 'TransactionCanceledException') throw e;
    return accepted(changeKey, deps);
  }
  await deps.sendVerification(email, signupId, token, input.schoolName.trim());
  return accepted(changeKey, deps);
}

export interface Accepted {
  accepted: true;
  changeKey: string;
  trialsFull?: true;
}

async function accepted(changeKey: string, deps: SignupDeps): Promise<Accepted> {
  return (await trialsFull(deps)) ? { accepted: true, changeKey, trialsFull: true } : { accepted: true, changeKey };
}

/**
 * A new verification link for a sign-up still waiting for one; the earlier link stops working. The answer is the same
 * whether or not the address is known, and nothing is sent for an unknown, verified or deleted sign-up.
 */
export async function resendVerification(input: { email: string; captchaToken: string; ip: string }, deps: SignupDeps): Promise<{ accepted: true }> {
  const email = normalizeEmail(input.email ?? '');
  if (!EMAIL.test(email) || email.length > 254) throw new SignupError('INVALID', 'A valid e-mail is required');
  if (!(await deps.verifyCaptcha(input.captchaToken, input.ip))) throw new SignupError('CAPTCHA', 'Could not verify you are human');

  const now = deps.now();
  const emailHash = sha256(email);
  await countAttempt(deps, input.ip, emailHash, now);

  const lockKey = { pk: `LOCK#email#${emailHash}`, sk: 'LOCK' };
  const signupId: string | undefined = (await deps.ddb.send(new GetCommand({ TableName: deps.table, Key: lockKey }))).Item?.signupId;
  if (!signupId) return { accepted: true };
  const key = { pk: `SIGNUP#${signupId}`, sk: 'REQUEST' };
  const req = (await deps.ddb.send(new GetCommand({ TableName: deps.table, Key: key }))).Item;
  if (req?.status !== 'pending_verify' || req.replacedAt) return { accepted: true };

  const token = deps.newToken();
  const ttl = epoch(now) + VERIFY_TTL_HOURS * HOUR;
  try {
    await deps.ddb.send(new TransactWriteCommand({ TransactItems: [
      { Put: { TableName: deps.table, Item: { pk: key.pk, sk: `VERIFY#${sha256(token)}`, expiresAt: new Date(ttl * 1000).toISOString(), ttl } } },
      { Update: { TableName: deps.table, Key: key, ConditionExpression: '#s = :pending', UpdateExpression: 'SET tokenHash = :h',
        ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':pending': 'pending_verify', ':h': sha256(token) } } },
    ] }));
  } catch (e) {
    if ((e as { name?: string }).name === 'TransactionCanceledException') return { accepted: true };
    throw e;
  }
  await deps.sendVerification(email, signupId, token, req.schoolName);
  return { accepted: true };
}

function cancelReasons(e: unknown): Array<{ Code?: string } | undefined> | null {
  return (e as { name?: string }).name === 'TransactionCanceledException'
    ? ((e as { CancellationReasons?: Array<{ Code?: string }> }).CancellationReasons ?? [])
    : null;
}

/** The approval transaction: only here do the school lock and the trial counter move. */
export async function verifyEmail(signupId: string, token: string, deps: SignupDeps): Promise<{ status: SignupStatus; schoolName: string }> {
  const key = { pk: `SIGNUP#${signupId}`, sk: 'REQUEST' };
  const req = (await deps.ddb.send(new GetCommand({ TableName: deps.table, Key: key }))).Item;
  if (!req) throw new SignupError('INVALID_TOKEN', 'This link is not valid');

  // The token is checked before anything about the request is revealed. Its row outlives verification
  // (it expires on its own), so a second click on the link still reads the status.
  const verifyKey = { pk: key.pk, sk: `VERIFY#${sha256(token)}` };
  const row = (await deps.ddb.send(new GetCommand({ TableName: deps.table, Key: verifyKey }))).Item;
  if (!row) throw new SignupError('INVALID_TOKEN', 'This link is not valid');
  if (req.status !== 'pending_verify') return { status: req.status, schoolName: req.schoolName };
  const tokenHash = sha256(token);
  if (req.tokenHash && req.tokenHash !== tokenHash) throw new SignupError('EXPIRED', 'This link was replaced by a newer one');
  const now = deps.now();
  if (new Date(row.expiresAt) < now) throw new SignupError('EXPIRED', 'This link has expired, sign up again');

  const pabson = req.archetype === 'PABSON';
  const at = now.toISOString();
  const transaction = (next: 'approved' | 'pending_approval') => {
    const approved = next === 'approved';
    const items: Array<[item: any, refused: 'request' | 'school' | 'email' | 'capacity']> = [
      [{ Update: { TableName: deps.table, Key: key, ConditionExpression: '#s = :pending AND (attribute_not_exists(tokenHash) OR tokenHash = :h)',
        UpdateExpression: 'SET #s = :next, gsi1pk = :g, verifiedAt = :at' + (approved ? ', approvedAt = :at, gsi1sk = :sk' : '') + ' REMOVE #ttl',
        ExpressionAttributeNames: { '#s': 'status', '#ttl': 'ttl' },
        ExpressionAttributeValues: { ':pending': 'pending_verify', ':h': tokenHash, ':next': next, ':g': `SIGNUP#${next}`, ':at': at, ...(approved ? { ':sk': `${at}#${signupId}` } : {}) } } }, 'request'],
    ];
    if (approved) items.push([{ Put: { TableName: deps.table, ConditionExpression: 'attribute_not_exists(pk)', Item: { pk: `LOCK#emis#${req.emisSchoolCode}`, sk: 'LOCK', signupId } } }, 'school']);
    items.push([{ Update: { TableName: deps.table, Key: { pk: `LOCK#email#${sha256(req.contactEmail)}`, sk: 'LOCK' }, ConditionExpression: 'signupId = :id',
      UpdateExpression: 'REMOVE #ttl, holdUntil', ExpressionAttributeNames: { '#ttl': 'ttl' }, ExpressionAttributeValues: { ':id': signupId } } }, 'email']);
    if (approved) items.push([trialSlot(deps), 'capacity']);
    return items;
  };
  // Returns which condition refused the transaction, or nothing when it was applied.
  const apply = async (next: 'approved' | 'pending_approval') => {
    const items = transaction(next);
    try {
      await deps.ddb.send(new TransactWriteCommand({ TransactItems: items.map(([item]) => item) }));
      return undefined;
    } catch (e) {
      const failed = cancelReasons(e)?.findIndex((r) => r?.Code === 'ConditionalCheckFailed') ?? -1;
      if (failed < 0) throw e;
      return items[failed][1];
    }
  };

  let next: 'approved' | 'pending_approval' = pabson ? 'approved' : 'pending_approval';
  let refused = await apply(next);
  // No trial slot free: the school waits on the owner's list, and takes its IEMIS lock and slot at approval.
  if (refused === 'capacity') {
    next = 'pending_approval';
    refused = await apply(next);
  }
  if (refused === 'request') {
    const current = (await deps.ddb.send(new GetCommand({ TableName: deps.table, Key: key }))).Item;
    if (current?.status === 'pending_verify') throw new SignupError('EXPIRED', 'This link was replaced by a newer one');
    return { status: current?.status ?? 'pending_approval', schoolName: req.schoolName };
  }
  // A newer sign-up for the same address has taken the e-mail lock.
  if (refused === 'email') throw new SignupError('EXPIRED', 'This link was replaced by a newer one');
  if (refused === 'school') throw new SignupError('SCHOOL_TAKEN', 'A school with this IEMIS code is already registered');
  if (next === 'approved') await emit(req, signupId, deps);
  return { status: next, schoolName: req.schoolName };
}

/** One live-trial slot, taken when a school is cleared to provision (PABSON at verification, GENERIC at owner approval). */
function trialSlot(deps: SignupDeps) {
  return { Update: { TableName: deps.table, Key: { pk: 'PLATFORM#CAPS', sk: 'TRIALS' }, ConditionExpression: 'attribute_exists(trialCap) AND (attribute_not_exists(trials) OR trials < trialCap)',
    UpdateExpression: 'ADD trials :one', ExpressionAttributeValues: { ':one': 1 } } };
}

async function emit(req: Record<string, any>, signupId: string, deps: SignupDeps) {
  await deps.emitApproved({ signupId, tenantName: req.schoolName, email: req.contactEmail, country: req.country, archetype: req.archetype });
}

/** Owner approval of a verified GENERIC school (no automatic lock: no verifiable identifier yet). The trial slot is taken here, so a rejected school never holds one. */
const ACTOR = /^[A-Za-z0-9_.:-]{1,64}$/;

function checkActor(actor: unknown): string {
  if (typeof actor !== 'string' || !ACTOR.test(actor)) throw new SignupError('INVALID', 'actor must be 1-64 letters, digits or _.:- (no e-mail addresses)');
  return actor;
}

/** One audit row per owner decision, beside the request. Written with UpdateItem so the worker needs no Put on SIGNUP# keys. */
function auditItem(signupId: string, at: string, action: 'approve' | 'reject', actor: string, deps: SignupDeps, reason?: string) {
  return { Update: { TableName: deps.table, Key: { pk: `SIGNUP#${signupId}`, sk: `AUDIT#${at}#${action}` }, ConditionExpression: 'attribute_not_exists(pk)',
    UpdateExpression: `SET actor = :a, #act = :act, #at = :at${reason ? ', reason = :r' : ''}`,
    ExpressionAttributeNames: { '#act': 'action', '#at': 'at' },
    ExpressionAttributeValues: { ':a': actor, ':act': action, ':at': at, ...(reason ? { ':r': reason } : {}) } } };
}

export interface PendingSignup {
  signupId: string;
  schoolName: string;
  contactEmail: string;
  country?: string;
  archetype: string;
  createdAt?: string;
  verifiedAt?: string;
}

/** Verified GENERIC sign-ups waiting for the owner, oldest first. */
export async function listPendingApproval(deps: SignupDeps, limit = 50): Promise<PendingSignup[]> {
  const res = await deps.ddb.send(new QueryCommand({
    TableName: deps.table, IndexName: 'GSI1', KeyConditionExpression: 'gsi1pk = :g',
    ExpressionAttributeValues: { ':g': 'SIGNUP#pending_approval' }, Limit: Math.min(Math.max(limit, 1), 100),
  }));
  return (res.Items ?? []).map((i) => ({
    signupId: String(i.pk).slice('SIGNUP#'.length), schoolName: i.schoolName, contactEmail: i.contactEmail,
    country: i.country, archetype: i.archetype, createdAt: i.createdAt, verifiedAt: i.verifiedAt,
  }));
}

/** The owner turns a GENERIC school down: the request and its e-mail lock expire in 30 days, the contact e-mail is dropped, nothing is provisioned. */
export async function rejectSignup(signupId: string, deps: SignupDeps, actorIn: unknown, reasonIn: unknown): Promise<void> {
  const actor = checkActor(actorIn);
  const reason = typeof reasonIn === 'string' ? reasonIn.trim().slice(0, 200) : '';
  if (!reason) throw new SignupError('INVALID', 'A reason is required to reject a sign-up');
  const key = { pk: `SIGNUP#${signupId}`, sk: 'REQUEST' };
  const req = (await deps.ddb.send(new GetCommand({ TableName: deps.table, Key: key }))).Item;
  if (!req || req.status !== 'pending_approval') throw new SignupError('NOT_FOUND', 'No verified sign-up is waiting for approval');
  const at = deps.now().toISOString();
  const ttl = epoch(deps.now()) + TERMINAL_TTL_DAYS * 86400;
  try {
    await deps.ddb.send(new TransactWriteCommand({ TransactItems: [
      { Update: { TableName: deps.table, Key: key, ConditionExpression: '#s = :pa',
        UpdateExpression: 'SET #s = :rj, gsi1pk = :g, gsi1sk = :sk, rejectedAt = :at, rejectedReason = :r, #ttl = :ttl REMOVE contactEmail',
        ExpressionAttributeNames: { '#s': 'status', '#ttl': 'ttl' },
        ExpressionAttributeValues: { ':pa': 'pending_approval', ':rj': 'rejected', ':g': 'SIGNUP#rejected', ':sk': `${at}#${signupId}`, ':at': at, ':r': reason, ':ttl': ttl } } },
      { Update: { TableName: deps.table, Key: { pk: `LOCK#email#${sha256(req.contactEmail)}`, sk: 'LOCK' }, ConditionExpression: 'signupId = :id',
        UpdateExpression: 'SET #ttl = :ttl', ExpressionAttributeNames: { '#ttl': 'ttl' }, ExpressionAttributeValues: { ':id': signupId, ':ttl': ttl } } },
      auditItem(signupId, at, 'reject', actor, deps, reason),
    ] }));
  } catch (e) {
    const reasons = cancelReasons(e);
    if (reasons?.[0]?.Code === 'ConditionalCheckFailed') throw new SignupError('NOT_FOUND', 'No verified sign-up is waiting for approval');
    throw e;
  }
}

export async function approveSignup(signupId: string, deps: SignupDeps, actorIn: unknown): Promise<void> {
  const actor = checkActor(actorIn);
  const key = { pk: `SIGNUP#${signupId}`, sk: 'REQUEST' };
  const req = (await deps.ddb.send(new GetCommand({ TableName: deps.table, Key: key }))).Item;
  if (!req || req.status !== 'pending_approval' || !req.verifiedAt) throw new SignupError('NOT_FOUND', 'No verified sign-up is waiting for approval');
  const at = deps.now().toISOString();
  try {
    await deps.ddb.send(new TransactWriteCommand({ TransactItems: [
      { Update: { TableName: deps.table, Key: key, ConditionExpression: '#s = :pa AND attribute_exists(verifiedAt)',
        UpdateExpression: 'SET #s = :ap, gsi1pk = :g, gsi1sk = :sk, approvedAt = :at',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':pa': 'pending_approval', ':ap': 'approved', ':g': 'SIGNUP#approved', ':sk': `${at}#${signupId}`, ':at': at } } },
      trialSlot(deps),
      auditItem(signupId, at, 'approve', actor, deps),
      ...(req.archetype === 'PABSON' ? [{ Update: { TableName: deps.table, Key: { pk: `LOCK#emis#${req.emisSchoolCode}`, sk: 'LOCK' },
        ConditionExpression: 'attribute_not_exists(pk) OR signupId = :id', UpdateExpression: 'SET signupId = :id', ExpressionAttributeValues: { ':id': signupId } } }] : []),
    ] }));
  } catch (e) {
    const reasons = cancelReasons(e);
    if (!reasons) throw e;
    const failed = reasons.findIndex((r) => r?.Code === 'ConditionalCheckFailed');
    if (failed === 0) throw new SignupError('NOT_FOUND', 'No verified sign-up is waiting for approval');
    if (failed === 1) throw new SignupError('AT_CAPACITY', 'No trial slot is free');
    if (failed === 3) throw new SignupError('SCHOOL_TAKEN', 'A school with this IEMIS code is already registered');
    throw e;
  }
  await emit(req, signupId, deps);
}

/** Re-emits approved sign-ups still not provisioned `olderThanMinutes` after their approval (gsi1sk is the approval time, so a school approved days after sign-up is not re-emitted at once). */
export async function reemitStuck(deps: SignupDeps, olderThanMinutes = 10): Promise<number> {
  const cutoff = new Date(deps.now().getTime() - olderThanMinutes * 60000).toISOString();
  const res = await deps.ddb.send(new QueryCommand({
    TableName: deps.table, IndexName: 'GSI1', KeyConditionExpression: 'gsi1pk = :g AND gsi1sk < :c',
    ExpressionAttributeValues: { ':g': 'SIGNUP#approved', ':c': `${cutoff}~` }, Limit: 25,
  }));
  let n = 0;
  for (const item of res.Items ?? []) {
    await emit(item, String(item.pk).slice('SIGNUP#'.length), deps);
    n++;
  }
  return n;
}

export interface ProvisionResult {
  signupId: string;
  tenantId?: string;
  success: boolean;
}

/** Marks an approved sign-up terminal and starts the clock on its rows; the e-mail lock is released 30 days later so the school can try again. Returns false when it was not approved. */
async function finish(signupId: string, deps: SignupDeps, status: 'provisioned' | 'failed', extra: { set?: string; values?: Record<string, unknown>; remove?: string; plan?: Record<string, unknown>; consentTenantId?: string }): Promise<boolean> {
  const key = { pk: `SIGNUP#${signupId}`, sk: 'REQUEST' };
  const req = (await deps.ddb.send(new GetCommand({ TableName: deps.table, Key: key }))).Item;
  if (!req || req.status !== 'approved') {
    deps.log?.(`Sign-up ${signupId}: a provision answer arrived while the row was ${req?.status ?? 'missing'}, ignored`);
    return false;
  }
  const ttl = epoch(deps.now()) + TERMINAL_TTL_DAYS * 86400;
  const items: any[] = [
    { Update: { TableName: deps.table, Key: key, ConditionExpression: '#s = :ap',
      UpdateExpression: `SET #s = :next, gsi1pk = :g, #ttl = :ttl${extra.set ?? ''}${extra.remove ? ` REMOVE ${extra.remove}` : ''}`,
      ExpressionAttributeNames: { '#s': 'status', '#ttl': 'ttl' },
      ExpressionAttributeValues: { ':ap': 'approved', ':next': status, ':g': `SIGNUP#${status}`, ':ttl': ttl, ...(extra.values ?? {}) } } },
    { Update: { TableName: deps.table, Key: { pk: `LOCK#email#${sha256(req.contactEmail)}`, sk: 'LOCK' }, ConditionExpression: 'signupId = :id',
      UpdateExpression: 'SET #ttl = :ttl', ExpressionAttributeNames: { '#ttl': 'ttl' }, ExpressionAttributeValues: { ':ttl': ttl, ':id': signupId } } },
  ];
  if (extra.plan) items.push({ Put: { TableName: deps.table, ConditionExpression: 'attribute_not_exists(pk)', Item: extra.plan } });
  // The REQUEST row expires; the school's acceptance of the terms is kept with its tenant.
  if (extra.consentTenantId && req.termsVersion) items.push({ Put: { TableName: deps.table, ConditionExpression: 'attribute_not_exists(pk)', Item: termsConsentRow(extra.consentTenantId, signupId, req) } });
  try {
    await deps.ddb.send(new TransactWriteCommand({ TransactItems: items }));
  } catch (e) {
    if (cancelReasons(e)) {
      deps.log?.(`Sign-up ${signupId}: the ${status} update was cancelled (already applied or the row changed)`);
      return false;
    }
    throw e;
  }
  return true;
}

const TENANT_ID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Applies the provisioner's answer. A failure keeps the school lock so a retry cannot create a second tenant. */
export async function applyProvisionResult(result: ProvisionResult, deps: SignupDeps): Promise<void> {
  const now = deps.now();
  if (!result.success) {
    await finish(result.signupId, deps, 'failed', {});
    return;
  }
  if (!result.tenantId || !TENANT_ID_SHAPE.test(result.tenantId)) throw new SignupError('INVALID', 'A successful provision needs a UUID-shaped tenant id');
  await finish(result.signupId, deps, 'provisioned', {
    set: ', tenantId = :t', values: { ':t': result.tenantId }, remove: 'contactEmail',
    plan: trialPlanRow(result.tenantId, now, TRIAL_DAYS),
    consentTenantId: result.tenantId,
  });
}

/** The tenant's record of the terms its sign-up accepted, with no e-mail and no full IP. */
export function termsConsentRow(tenantId: string, signupId: string, req: Record<string, unknown>): Record<string, unknown> {
  return {
    pk: tenantId,
    sk: `CONSENT#terms#${req.termsVersion}`,
    termsVersion: req.termsVersion,
    acceptedAt: req.termsAcceptedAt,
    ...(req.termsIpPrefix ? { ipPrefix: req.termsIpPrefix } : {}),
    signupId,
    source: 'signup',
  };
}

export const SIGNUP_PROVISION_REFUSED_DETAIL_TYPE = 'SignupProvisionRefused';

/** The provisioner refused a request it re-checked (not approved, wrong tier). The lock stays; the owner sees the reason. */
export async function applyProvisionRefusal(refusal: { signupId: string; reason: string }, deps: SignupDeps): Promise<void> {
  await finish(refusal.signupId, deps, 'failed', { set: ', refusedReason = :r', values: { ':r': String(refusal.reason).slice(0, 200) } });
}
