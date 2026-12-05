import { isDeepStrictEqual as equal } from 'node:util';
import { format, type HookFormat } from './format.js';

type ObjectValue = Record<string, unknown>;
export type HookTarget = 'claude' | 'codex' | 'cursor';
export type HookEntry = { owner: string; event: string; shell: ObjectValue; callback: ObjectValue & { command: string } };
export type HookHistory = { kind: 'confirmed'; entries: HookEntry[] } | { kind: 'legacy' | 'unfinished' };
export type HookInput = { target: HookTarget; documentJson: string | null; historyJson: string | null; intentsJson: string };
type Reason = 'invalid-document' | 'invalid-input' | 'invalid-intents' | 'corrupt-history' | 'legacy' | 'unfinished' | 'missing' | 'ambiguous' | 'collision';
type Location = { eventIndex: number; groupIndex: number | null; callbackIndex: number };
type Action = { kind: 'keep' | 'replace' | 'remove' | 'add'; index: number; location?: Location };
export type HookPlan = { ok: false; reason: Reason; index?: number } | { ok: true; document: ObjectValue | null; next: HookEntry[]; actions: Action[]; shifted: boolean };
export type Slot = { event: string; shell: ObjectValue; value: unknown; list: unknown[]; location: Location };
const object = (x: unknown): x is ObjectValue => x !== null && typeof x === 'object' && !Array.isArray(x);
const exact = (x: ObjectValue, keys: string[]) => Object.keys(x).length === keys.length && keys.every(k => Object.hasOwn(x, k));
// Compare decimal coefficients and powers directly, without rounding the source a second time.
function decimal(text: string) {
  const [mantissa,exponent = '0'] = text.toLowerCase().split('e');
  const [whole,fraction = ''] = mantissa.replace(/^-/,'').split('.');
  const digits = (whole+fraction).replace(/^0+/,'');
  if (!digits) return mantissa.startsWith('-') ? '-0' : '0';
  let end = digits.length;
  while (digits[end-1] === '0') end--;
  const significant = digits.slice(0,end);
  const power = Number(exponent) - fraction.length + digits.length - significant.length;
  return (mantissa.startsWith('-') ? '-' : '') + significant + 'e' + power;
}
export function parseHookJson(text: unknown, legacyNumbers = false): unknown {
  if (typeof text !== 'string') throw new Error('Expected JSON text');
  let members = 0;
  const parsed: unknown = JSON.parse(text, (_key, value: unknown, context?: { source?: string }) => {
    if (object(value)) members += Object.keys(value).length;
    if (typeof value === 'number' && (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)) || (!context?.source || (String(value) !== context.source && (!legacyNumbers || decimal(String(value)) !== decimal(context.source)))))) throw new Error('Unsupported number');
    return value;
  });
  // JSON.parse collapses repeated keys, including keys with different escape spellings.
  let named = 0;
  for (const token of text.matchAll(/"(?:\\.|[^"\\])*"(\s*:)?/gs)) if (token[1]) named++;
  if (named !== members) throw new Error('Duplicate JSON member');
  return parsed;
}
function entries(x: unknown, native: HookFormat): x is HookEntry[] {
  return Array.isArray(x) && x.every(e => object(e) && exact(e, ['owner', 'event', 'shell', 'callback']) && typeof e.owner === 'string' && e.owner.length && typeof e.event === 'string' && e.event.length && object(e.shell) && native.accepts(e.shell) && object(e.callback) && typeof e.callback.command === 'string' && e.callback.command.length);
}
function sameScope(a: Pick<HookEntry, 'event' | 'shell'>, b: Pick<HookEntry, 'event' | 'shell'>) {
  return a.event === b.event && equal(a.shell, b.shell);
}
export function planHooks(input: HookInput): HookPlan {
  return planHooksFromUnknown(input);
}
function planHooksFromUnknown(input: unknown): HookPlan {
  if (!object(input) || !exact(input, ['target', 'documentJson', 'historyJson', 'intentsJson']) || !Object.values(Object.getOwnPropertyDescriptors(input)).every(d => 'value' in d) || (input.target !== 'claude' && input.target !== 'cursor' && input.target !== 'codex')) return { ok: false, reason: 'invalid-input' };
  const native = format(input.target);
  let reason: Reason = 'corrupt-history';
  try {
    let previous: HookEntry[] = [];
    if (input.historyJson !== null) {
      const h = parseHookJson(input.historyJson);
      if (object(h) && exact(h, ['kind']) && (h.kind === 'unfinished' || h.kind === 'legacy')) return { ok: false, reason: h.kind };
      if (!object(h) || h.kind !== 'confirmed' || !exact(h, ['kind', 'entries']) || !entries(h.entries, native)) return { ok: false, reason };
      previous = h.entries;
    }
    if (new Set(previous.map(e => e.owner)).size !== previous.length) return { ok: false, reason };
    reason = 'invalid-intents';
    const wanted = parseHookJson(input.intentsJson);
    if (!entries(wanted, native)) return { ok: false, reason };
    reason = 'invalid-document';
    const doc = input.documentJson === null ? native.empty() : parseHookJson(input.documentJson,native.acceptsLegacyJson);
    if (!object(doc) || (Object.hasOwn(doc, 'hooks') && !object(doc.hooks))) return { ok: false, reason };
    const hooks = object(doc.hooks) ? doc.hooks : {};
    const all = Object.entries(hooks).flatMap(([event,list],index) => Array.isArray(list) ? native.slots(event,index,list) : []);
    const owned = new Map<Slot, string>();
    const actions: Action[] = [];
    for (const [index, e] of previous.entries()) {
      const matches = all.filter(s => sameScope(s, e) && equal(s.value, e.callback));
      if (matches.length === 0) return { ok: false, reason: 'missing', index };
      if (matches.length !== 1 || owned.has(matches[0])) return { ok: false, reason: 'ambiguous', index };
      owned.set(matches[0], e.owner);
    }
    for (const [index, e] of wanted.entries()) {
      if (Object.hasOwn(hooks, e.event) && !Array.isArray(hooks[e.event])) return { ok: false, reason, index };
      const collides = (scope: Pick<HookEntry, 'event' | 'shell'>, value: unknown) => sameScope(e, scope) && object(value) && native.matches(value,e.callback);
      if (wanted.slice(0, index).some(p => p.owner === e.owner || collides(p, p.callback)) || all.some(s => owned.get(s) !== e.owner && collides(s, s.value))) return { ok: false, reason: 'collision', index };
    }
    const retained = new Set<string>();
    const removals: Slot[] = [];
    for (const [slot, owner] of owned) {
      const index = wanted.findIndex(e => e.owner === owner);
      const desired = wanted[index];
      if (desired && sameScope(slot, desired)) {
        retained.add(owner);
        actions.push({ kind: equal(slot.value, desired.callback) ? 'keep' : 'replace', index, location: slot.location });
        slot.list[slot.location.callbackIndex] = desired.callback;
      } else {
        removals.push(slot);
        actions.push({ kind: 'remove', index: previous.findIndex(e => e.owner === owner), location: slot.location });
      }
    }
    for (const s of removals.sort((a, b) => b.location.callbackIndex - a.location.callbackIndex)) s.list.splice(s.location.callbackIndex, 1);
    for (const [index, e] of wanted.entries()) {
      if (retained.has(e.owner)) continue;
      if (!Object.hasOwn(hooks, e.event)) Object.defineProperty(hooks, e.event, { value: [], enumerable: true, configurable: true, writable: true });
      native.append(hooks[e.event] as unknown[],e);
      actions.push({ kind: 'add', index });
    }
    if (wanted.length) doc.hooks = hooks;
    return { ok: true, document: input.documentJson === null && !wanted.length ? null : doc, next: wanted, actions, shifted: removals.length > 0 };
  } catch { return { ok: false, reason }; }
}
