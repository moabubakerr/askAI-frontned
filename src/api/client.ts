/**
 * The only door to the data.
 *
 * The API is always same-origin: the client calls `/api/chat` and `/api/health`
 * as relative paths, with no host and no port anywhere in client code. Whatever
 * serves this bundle also proxies `/api/` to the service — nginx in the
 * container, the Vite dev server in development — and strips the prefix, so
 * `/api/chat` arrives at the service as `/chat`.
 *
 * That is what makes the service's missing CORS middleware a non-issue: the
 * browser never makes a cross-origin request, so no preflight is ever sent.
 *
 * Set `VITE_USE_FIXTURES=true` to resolve from the sample fixtures instead.
 */

import {
  resolveFixture,
  resolveReadFixture,
  resolveAskFixture,
  fixtureSession,
  resolveFeedbackFixture,
} from './fixtures';
import type {
  AskRequest,
  AskResponse,
  ChatRequest,
  ChatResponse,
  StreamStage,
  FeedbackRequest,
  FeedbackResponse,
  House,
  ReadResponse,
  SessionState,
  Source,
  SourceAnswer,
} from './types';
import { followUpsOf, housesAsked } from './types';

const USE_FIXTURES = import.meta.env.VITE_USE_FIXTURES === 'true';

/**
 * How long a fixture answer pretends to take, so the loading states are real
 * while developing offline. `VITE_FIXTURE_LATENCY` overrides it — the test
 * suite sets 0, because a wait that makes the dev app feel like the service
 * only makes the suite slow.
 */
const FIXTURE_LATENCY_MS = Number(import.meta.env.VITE_FIXTURE_LATENCY ?? 2500);

/**
 * The first request after a service restart embeds the indicator catalog and
 * takes ~10s; later ones take 2–12s. When the KAP platform answers
 * (ASKAI_ENGINE=kap), a trend reads one period per tool call and takes ~2
 * minutes, and the service waits for KAP up to KAP_TIMEOUT_S (300s on the test
 * stand). This sits above that, so the client is never the one to cut a good
 * answer short.
 */
export const TIMEOUT_MS = 330_000;

/**
 * `/ask` reaches Oxford Economics, which takes ~20s cold, and SCAI's half may
 * be a KAP run with the same ~2-minute trends as `/chat`. Same limit, for the
 * same reason.
 */
export const ASK_TIMEOUT_MS = 330_000;

/**
 * The reader asked a house this deployment cannot reach.
 *
 * Distinct from a failure: nothing went wrong, the option simply is not
 * available here, and the UI stops offering it rather than letting the reader
 * pick it again.
 */
export class SourceUnavailable extends Error {
  readonly detail: string;

  constructor(detail: string) {
    super(detail);
    this.name = 'SourceUnavailable';
    this.detail = detail;
  }
}

export class ChatError extends Error {
  readonly status: number | null;

  constructor(message: string, status: number | null = null) {
    super(message);
    this.name = 'ChatError';
    this.status = status;
  }
}

export function isFixtureMode(): boolean {
  return USE_FIXTURES;
}

async function post<T>(path: string, req: ChatRequest): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

  try {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req),
      signal: controller.signal,
    });

    // A handled request is always 200 — including "no data", which arrives as
    // `ok: false` in the body. Anything else here is a transport or server
    // failure, not an answer.
    if (!res.ok) throw new ChatError(`${res.status} ${res.statusText}`, res.status);

    return (await res.json()) as T;
  } catch (cause) {
    if (cause instanceof DOMException && cause.name === 'AbortError') {
      throw new ChatError('timeout');
    }
    throw cause;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The same answer as `/chat`, preceded by events saying where the work has got
 * to.
 *
 * Streaming is the same URL as `/chat`, opted into with an `Accept` header: without
 * it the service returns the JSON body as before, so falling back costs nothing.
 *
 * Three things shape this. It is a POST with a body, so `EventSource` cannot be
 * used and the frames are read and parsed here. The answer text is **not**
 * streamed token by token and will not be — figures are checked against the
 * source data only once the whole answer exists, so nothing can be shown before
 * that without risking showing a number and then withdrawing it. And because a
 * stream commits to HTTP 200 before the work starts, a failure arrives as an
 * `error` event rather than a status code: a stream that ends with neither an
 * answer nor an error is a failure too, not an empty success.
 */
export async function chatStream(
  req: ChatRequest,
  onStage: (stage: StreamStage) => void,
  onText?: (text: string) => void,
  onFollowUps?: (followUps: string[]) => void,
): Promise<ChatResponse> {
  if (USE_FIXTURES) return streamFixture(req, onStage, onText, onFollowUps);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

  try {
    const res = await fetch('/api/chat', streamInit(req, controller.signal));
    if (!res.ok) throw new ChatError(`${res.status} ${res.statusText}`, res.status);
    return await readEventStream(res, onStage, onText, onFollowUps);
  } catch (cause) {
    if (cause instanceof DOMException && cause.name === 'AbortError') {
      throw new ChatError('timeout');
    }
    throw cause;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The same request as `/chat`, with the header that opts into the stream.
 * Without it the service answers with the JSON body exactly as before, so
 * falling back is a matter of dropping one header.
 */
export function streamInit(req: ChatRequest | AskRequest, signal?: AbortSignal): RequestInit {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify(req),
    ...(signal ? { signal } : {}),
  };
}

/**
 * Read the frames until the answer arrives.
 *
 * Separate from the request so it can be exercised on its own: the failure
 * paths are the interesting part, and a stream commits to HTTP 200 before the
 * work starts, so nothing can be learned from a status code afterwards.
 */
export async function readEventStream(
  res: Response,
  onStage: (stage: StreamStage) => void,
  /**
   * The answer so far, after each fragment. Accumulation happens here so a
   * caller only ever holds one string, and a `replace` arrives as an empty one.
   */
  onText?: (text: string) => void,
  /**
   * Suggestions for the next question. They arrive in their own event after the
   * answer, so they never hold it up — and often do not arrive at all.
   */
  onFollowUps?: (followUps: string[]) => void,
): Promise<ChatResponse> {
  const progress = progressOf(onStage, onText);
  let answer = null as ChatResponse | null;

  await readFrames(res, (frame) => {
    progress(frame);
    if (frame.event === 'follow_ups') {
      onFollowUps?.(followUpsOf((frame.data as FollowUpsEvent).follow_ups));
    }
    if (frame.event === 'answer') answer = frame.data as unknown as ChatResponse;
  });

  // Ended having said nothing: a failure, not an empty success.
  if (!answer) throw new ChatError('stream ended without an answer');

  // `answer` is authoritative. Where it differs from what the deltas built —
  // and after a `replace` it will — this is the text that is correct.
  return answer;
}

interface Frame {
  event: string;
  data: Record<string, unknown>;
}

/**
 * Every frame of a stream, in order, until it closes. An `error` frame is
 * thrown rather than handed on: a stream commits to 200 before the work
 * starts, so this is the only way a failure can arrive.
 */
async function readFrames(res: Response, onFrame: (frame: Frame) => void): Promise<void> {
  if (!res.body) throw new ChatError('no stream');

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });

    // Frames are separated by a blank line; a partial one waits in the buffer
    // until the rest of it arrives.
    let split = buffer.indexOf(FRAME_END);
    while (split !== -1) {
      const frame = parseFrame(buffer.slice(0, split));
      buffer = buffer.slice(split + FRAME_END.length);

      if (frame) {
        if (frame.event === 'error') {
          throw new ChatError(
            typeof frame.data['message'] === 'string'
              ? (frame.data['message'] as string)
              : 'stream failed',
          );
        }
        onFrame(frame);
      }

      split = buffer.indexOf(FRAME_END);
    }
  }
}

/**
 * The `stage`, `delta` and `replace` events, which `/chat` and SCAI's half of
 * `/ask` send identically.
 */
function progressOf(
  onStage?: (stage: StreamStage) => void,
  onText?: (text: string) => void,
): (frame: Frame) => void {
  let streamed = '';

  return (frame) => {
    if (frame.event === 'stage') onStage?.(frame.data as StreamStage);

    // Fragments are released at complete paragraph, bullet or sentence
    // boundaries and never mid-`**`, so the accumulated string is always
    // valid Markdown and can be re-rendered as it stands.
    if (frame.event === 'delta' && typeof frame.data['text'] === 'string') {
      streamed += frame.data['text'] as string;
      onText?.(streamed);
    }

    // The answer failed verification after streaming began: everything drawn
    // so far is wrong, and the correct text is in the `answer` event behind
    // this one. Rare, and the case that matters.
    if (frame.event === 'replace') {
      streamed = '';
      onText?.('');
    }
  };
}

/** A blank line ends a frame. */
const FRAME_END = '\n\n';

/** One SSE frame: `event:` and `data:` lines, with a trailing CR tolerated. */
function parseFrame(frame: string): Frame | null {
  let event = 'message';
  const data: string[] = [];

  for (const raw of frame.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (line.startsWith(':')) continue; // a comment, often a keep-alive
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) data.push(line.slice(5).trim());
  }

  if (data.length === 0) return null;
  try {
    return { event, data: JSON.parse(data.join('\n')) as Record<string, unknown> };
  } catch {
    return null;
  }
}

/** The fixtures walk the same stages so the caption is exercised offline. */
async function streamFixture(
  req: ChatRequest,
  onStage: (stage: StreamStage) => void,
  onText?: (text: string) => void,
  onFollowUps?: (followUps: string[]) => void,
): Promise<ChatResponse> {
  const answer = resolveFixture(req);
  const stages: StreamStage[] = [
    { stage: 'understanding' },
    { stage: 'resolved', indicator: 'Real GDP' },
    { stage: 'retrieving', indicator: 'Real GDP' },
    { stage: 'composing' },
  ];

  for (const stage of stages) {
    onStage(stage);
    await new Promise((resolve) => setTimeout(resolve, FIXTURE_LATENCY_MS / (stages.length + 2)));
  }

  // Released a paragraph at a time, the way the service releases it.
  if (onText) {
    let shown = '';
    for (const part of answer.answer.split('\n\n')) {
      shown += (shown ? '\n\n' : '') + part;
      onText(shown);
      await new Promise((resolve) => setTimeout(resolve, 90));
    }
  }

  // Its own event, after the answer, exactly as the service sends it.
  onFollowUps?.(followUpsOf(answer.follow_ups));
  return answer;
}

export async function chat(req: ChatRequest): Promise<ChatResponse> {
  if (USE_FIXTURES) {
    await new Promise((resolve) => setTimeout(resolve, FIXTURE_LATENCY_MS));
    return resolveFixture(req);
  }
  return post<ChatResponse>('/api/chat', req);
}

/**
 * Ask one house, or both, in one reply.
 *
 * Both halves arrive together, so neither can be shown early — `askStream` is
 * what the UI uses. This is the same request without the `Accept` header, kept
 * as the fallback. A half that failed comes back as `ok: false` inside a 200 —
 * never a reason to discard the half that worked.
 */
export async function ask(req: AskRequest): Promise<AskResponse> {
  if (USE_FIXTURES) {
    await new Promise((resolve) => setTimeout(resolve, FIXTURE_LATENCY_MS));
    return resolveAskFixture(req);
  }

  const controller = new AbortController();
  // Above the server's 120s ceiling, so a slow answer is never cut off by the
  // client first.
  const timer = setTimeout(() => controller.abort(), ASK_TIMEOUT_MS);

  try {
    const res = await fetch('/api/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req),
      signal: controller.signal,
    });

    if (!res.ok) throw await askFailure(res);
    return (await res.json()) as AskResponse;
  } catch (cause) {
    if (cause instanceof DOMException && cause.name === 'AbortError') {
      throw new ChatError('timeout');
    }
    throw cause;
  } finally {
    clearTimeout(timer);
  }
}

/** The suggestions event, which follows the answer rather than holding it up. */
export interface FollowUpsEvent {
  message_id?: string;
  source?: string;
  follow_ups?: string[];
}

export interface AskStreamHandlers {
  /** SCAI's stages, exactly as `/chat` sends them. */
  onStage?: (stage: StreamStage) => void;
  /** SCAI's answer so far, exactly as `/chat` releases it. */
  onText?: (text: string) => void;
  /** One house's answer, as soon as that house has finished. */
  onPanel?: (panel: SourceAnswer) => void;
  /** Suggestions for the next question, once the answer is out. */
  onFollowUps?: (followUps: string[]) => void;
}

/**
 * `/ask`, with each house shown as soon as it has answered.
 *
 * Oxford takes about 20 seconds cold and SCAI a few, so waiting for both would
 * hold SCAI's answer back for no reason. The same URL opts into the stream
 * with the same `Accept` header as `/chat`: SCAI's progress arrives as
 * `stage`, `delta` and `replace`, then an `scai` and an `oxford` event carry
 * each half as it lands, then `answer` carries the whole body.
 *
 * A refusal to ask at all — Oxford not configured here — is still a status
 * code, because it is decided before the stream starts.
 */
export async function askStream(
  req: AskRequest,
  handlers: AskStreamHandlers = {},
): Promise<AskResponse> {
  if (USE_FIXTURES) return askStreamFixture(req, handlers);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ASK_TIMEOUT_MS);

  try {
    const res = await fetch('/api/ask', streamInit(req, controller.signal));
    if (!res.ok) throw await askFailure(res);
    return await readAskStream(res, req.source, handlers);
  } catch (cause) {
    if (cause instanceof DOMException && cause.name === 'AbortError') {
      throw new ChatError('timeout');
    }
    throw cause;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Read `/ask`'s frames until the whole body arrives.
 *
 * `answer` is authoritative, as on `/chat`. If the stream closes without it
 * but a house had already answered, that answer is kept rather than taken off
 * the screen: the missing half is marked as failed, and the panel says so in
 * its own words. Only a stream that delivered nothing is a failure.
 */
export async function readAskStream(
  res: Response,
  source: Source,
  handlers: AskStreamHandlers = {},
): Promise<AskResponse> {
  const progress = progressOf(handlers.onStage, handlers.onText);
  let answer = null as AskResponse | null;
  const arrived: Partial<Record<House, SourceAnswer>> = {};

  await readFrames(res, (frame) => {
    progress(frame);
    if (frame.event === 'answer') answer = frame.data as unknown as AskResponse;
    if (frame.event === 'follow_ups') {
      handlers.onFollowUps?.(followUpsOf((frame.data as FollowUpsEvent).follow_ups));
    }
    if (frame.event === 'scai' || frame.event === 'oxford') {
      const panel = panelOf(frame.event, frame.data);
      if (panel) {
        arrived[frame.event] = panel;
        handlers.onPanel?.(panel);
      }
    }
  });

  if (answer) return answer;
  if (!arrived.scai && !arrived.oxford) throw new ChatError('stream ended without an answer');

  const asked = housesAsked(source);
  const half = (house: House): SourceAnswer | null =>
    asked.includes(house)
      ? (arrived[house] ?? { source: house, ok: false, answer: '', error: null })
      : null;
  return { source, scai: half('scai'), oxford: half('oxford') };
}

/**
 * One house's answer from its event. Taken either as the answer itself or
 * wrapped under the house's name, so either spelling of the event reads the
 * same.
 */
function panelOf(house: House, data: Record<string, unknown>): SourceAnswer | null {
  const inner = data[house];
  const body = inner && typeof inner === 'object' ? (inner as Record<string, unknown>) : data;
  if (typeof body['ok'] !== 'boolean') return null;
  return { ...(body as unknown as SourceAnswer), source: house };
}

/** Why `/ask` refused before answering. */
async function askFailure(res: Response): Promise<Error> {
  if (res.status === 503 || res.status === 502) {
    // `detail.message` is written for a reader, so it is shown as written.
    const body = (await res.json().catch(() => null)) as
      | { detail?: { message?: string } }
      | null;
    const message = body?.detail?.message ?? `${res.status} ${res.statusText}`;
    return res.status === 503 ? new SourceUnavailable(message) : new ChatError(message, 502);
  }
  return new ChatError(`${res.status} ${res.statusText}`, res.status);
}

/**
 * The fixtures release SCAI first and Oxford well after, the way the service
 * does, so the half-answered state is exercised offline.
 */
async function askStreamFixture(
  req: AskRequest,
  handlers: AskStreamHandlers,
): Promise<AskResponse> {
  const response = resolveAskFixture(req);

  if (response.scai) {
    await streamFixture(
      { message: req.message, session_id: req.session_id },
      handlers.onStage ?? (() => {}),
      handlers.onText,
    );
    handlers.onPanel?.(response.scai);
    handlers.onFollowUps?.(followUpsOf(response.scai.follow_ups));
  }

  if (response.oxford) {
    await new Promise((resolve) => setTimeout(resolve, FIXTURE_LATENCY_MS));
    handlers.onPanel?.(response.oxford);
  }

  return response;
}

/** The read-it-for-me view of the same question. Same request shape. */
export async function read(req: ChatRequest): Promise<ReadResponse> {
  if (USE_FIXTURES) {
    await new Promise((resolve) => setTimeout(resolve, FIXTURE_LATENCY_MS));
    return resolveReadFixture(req);
  }
  return post<ReadResponse>('/api/read', req);
}

/**
 * Ends the server-side conversation.
 *
 * Without this, a reused session id carries the previous indicator into an
 * unrelated topic — the reader asks about something new and silently gets the
 * old subject back.
 */
export async function endSession(sessionId: string): Promise<void> {
  if (USE_FIXTURES) return;

  try {
    await fetch(`/api/session/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
  } catch {
    // A session the server never had, or a network blip. The client has already
    // moved to a new id either way, so there is nothing to recover.
  }
}

/** What the server remembers for a session. For the debug panel. */
export async function getSession(sessionId: string): Promise<SessionState | null> {
  if (USE_FIXTURES) return fixtureSession(sessionId);

  try {
    const res = await fetch(`/api/session/${encodeURIComponent(sessionId)}`);
    if (!res.ok) return null;
    return (await res.json()) as SessionState;
  } catch {
    return null;
  }
}

/**
 * A rating the reader gave an answer.
 *
 * `comment_required: true` on a rejection means the score was fine and the
 * comment was missing — a different repair from a rating that was itself
 * invalid, so the two are told apart here rather than merged into one error.
 */
export class FeedbackRejected extends ChatError {
  readonly commentRequired: boolean;

  constructor(message: string, commentRequired: boolean) {
    super(message, 422);
    this.name = 'FeedbackRejected';
    this.commentRequired = commentRequired;
  }
}

export async function sendFeedback(req: FeedbackRequest): Promise<FeedbackResponse> {
  if (USE_FIXTURES) {
    await new Promise((resolve) => setTimeout(resolve, FIXTURE_LATENCY_MS));
    return resolveFeedbackFixture(req);
  }

  const res = await fetch('/api/feedback', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(req),
  });

  if (res.status === 422) {
    // `detail.message` is written for a reader, so it is shown verbatim rather
    // than replaced with wording invented here.
    const body = (await res.json().catch(() => null)) as
      | { detail?: { message?: string; comment_required?: boolean } }
      | null;
    throw new FeedbackRejected(
      body?.detail?.message ?? 'rejected',
      body?.detail?.comment_required === true,
    );
  }

  if (!res.ok) throw new ChatError(`${res.status} ${res.statusText}`, res.status);
  return (await res.json()) as FeedbackResponse;
}

/**
 * `GET /health` answers as soon as the process is up. It does **not** prove the
 * database or the models are reachable, so it is reported as "the service is
 * responding" and never as "the data is fine".
 */
export async function health(): Promise<boolean> {
  if (USE_FIXTURES) return true;

  try {
    const res = await fetch('/api/health');
    if (!res.ok) return false;
    const body = (await res.json()) as { status?: string };
    return body.status === 'ok';
  } catch {
    return false;
  }
}
