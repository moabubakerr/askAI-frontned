import { describe, expect, it } from 'vitest';
import { readAskStream, readEventStream, streamInit, ChatError } from '../api/client';
import type { SourceAnswer, StreamStage } from '../api/types';

/**
 * The SSE reader, exercised on its own.
 *
 * Streaming is the same URL as `/chat`, opted into with an `Accept` header, and
 * the answer still arrives in one piece at the end — only the stages are
 * incremental. The failure paths matter as much as the happy one: a stream
 * commits to HTTP 200 before the work starts, so nothing can be learned from a
 * status code afterwards.
 */
function streamOf(...frames: string[]): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      for (const frame of frames) controller.enqueue(encoder.encode(frame));
      controller.close();
    },
  });

  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

const ANSWER = {
  message_id: 'm1',
  answer: 'Real GDP was 185.17 Bn QAR in 2025-Q4.',
  facts_payload: { ok: true, facts: {}, citations: [] },
  chart: null,
  verified: true,
  readable: true,
};

function frame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

describe('the answer stream', () => {
  it('opts in with a header rather than a different endpoint', () => {
    const init = streamInit({ message: 'x', session_id: 's1' });

    // Same URL, same body: dropping this header is the whole fallback.
    expect((init.headers as Record<string, string>)['Accept']).toBe('text/event-stream');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ message: 'x', session_id: 's1' });
  });

  it('reports the stages and returns the answer', async () => {
    const stages: StreamStage[] = [];
    const answer = await readEventStream(
      streamOf(frame('stage', { stage: 'understanding' }), frame('answer', ANSWER)),
      (s) => stages.push(s),
    );

    expect(stages.map((s) => s.stage)).toEqual(['understanding']);
    expect(answer.answer).toContain('185.17');
  });

  it('carries the indicator, which is the point of streaming at all', async () => {
    const stages: StreamStage[] = [];
    await readEventStream(
      streamOf(
        frame('stage', { stage: 'resolved', indicator: 'Real GDP' }),
        frame('stage', { stage: 'retrieving', indicator: 'Real GDP' }),
        frame('answer', ANSWER),
      ),
      (s) => stages.push(s),
    );

    // Naming the match before the answer lands is what makes a wrong match
    // obvious immediately, rather than after reading the wrong answer.
    expect(stages[0]?.indicator).toBe('Real GDP');
    expect(stages[1]?.stage).toBe('retrieving');
  });

  it('reads a frame that arrives split across chunks', async () => {
    const stages: StreamStage[] = [];
    await readEventStream(
      streamOf('event: stage\ndata: {"stage": "com', 'posing"}\n\n', frame('answer', ANSWER)),
      (s) => stages.push(s),
    );

    expect(stages.map((s) => s.stage)).toEqual(['composing']);
  });

  it('treats an error event as the failure it is', async () => {
    await expect(
      readEventStream(
        streamOf(
          frame('stage', { stage: 'understanding' }),
          frame('error', { message: 'upstream down' }),
        ),
        () => {},
      ),
    ).rejects.toThrow('upstream down');
  });

  it('treats a stream that ends saying nothing as a failure, not an empty answer', async () => {
    await expect(
      readEventStream(streamOf(frame('stage', { stage: 'understanding' })), () => {}),
    ).rejects.toBeInstanceOf(ChatError);
  });

  it('ignores keep-alive comments', async () => {
    const answer = await readEventStream(streamOf(': keep-alive\n\n', frame('answer', ANSWER)), () => {});
    expect(answer.message_id).toBe('m1');
  });
});

describe('the answer as it arrives', () => {
  it('accumulates deltas into valid Markdown as it goes', async () => {
    const texts: string[] = [];
    await readEventStream(
      streamOf(
        frame('delta', { text: 'Real GDP was **185.17 Bn QAR** in 2025-Q4.\n\n' }),
        frame('delta', { text: 'That is up from 181.49 Bn QAR a year earlier.' }),
        frame('answer', ANSWER),
      ),
      () => {},
      (text) => texts.push(text),
    );

    // Each fragment is a complete unit, so every accumulated string stands on
    // its own — no partial `**` ever reaches the renderer.
    expect(texts[0]).toBe('Real GDP was **185.17 Bn QAR** in 2025-Q4.\n\n');
    expect(texts[1]).toContain('a year earlier.');
    expect(texts.every((t) => (t.match(/\*\*/g) ?? []).length % 2 === 0)).toBe(true);
  });

  it('clears what was drawn when the answer failed verification', async () => {
    const texts: string[] = [];
    const answer = await readEventStream(
      streamOf(
        frame('delta', { text: 'Real GDP was 999 Bn QAR.' }),
        frame('replace', { reason: 'failed verification' }),
        frame('answer', ANSWER),
      ),
      () => {},
      (text) => texts.push(text),
    );

    // Everything streamed is discarded, and the corrected text follows.
    expect(texts).toEqual(['Real GDP was 999 Bn QAR.', '']);
    expect(answer.answer).toContain('185.17');
  });

  it('lets the answer event win over what the deltas built', async () => {
    const answer = await readEventStream(
      streamOf(frame('delta', { text: 'a draft that differs' }), frame('answer', ANSWER)),
      () => {},
      () => {},
    );

    expect(answer.answer).toBe(ANSWER.answer);
  });

  it('is correct for a caller that ignores deltas entirely', async () => {
    const answer = await readEventStream(
      streamOf(frame('delta', { text: 'ignored' }), frame('answer', ANSWER)),
      () => {},
    );

    expect(answer.answer).toContain('185.17');
  });
});

const SCAI: SourceAnswer = {
  source: 'scai',
  ok: true,
  answer: 'Real GDP grew 2.1% in 2024.',
  error: null,
  message_id: 'm1',
};

const OXFORD: SourceAnswer = {
  source: 'oxford',
  ok: true,
  answer: 'Qatar GDP grew 2.4% in 2024.',
  error: null,
  message_id: 'ox_1',
};

describe('the two-house stream', () => {
  it('hands each house over as it lands, SCAI first', async () => {
    const order: string[] = [];
    const stages: StreamStage[] = [];
    const texts: string[] = [];

    const answer = await readAskStream(
      streamOf(
        frame('stage', { stage: 'understanding' }),
        frame('delta', { text: 'Real GDP grew 2.1% in 2024.' }),
        frame('scai', SCAI),
        frame('oxford', OXFORD),
        frame('answer', { source: 'combined', scai: SCAI, oxford: OXFORD }),
      ),
      'combined',
      {
        onStage: (s) => stages.push(s),
        onText: (t) => texts.push(t),
        onPanel: (p) => order.push(p.source),
      },
    );

    // SCAI's progress is the same as on `/chat`.
    expect(stages.map((s) => s.stage)).toEqual(['understanding']);
    expect(texts).toEqual(['Real GDP grew 2.1% in 2024.']);
    expect(order).toEqual(['scai', 'oxford']);
    expect(answer.oxford?.answer).toContain('2.4%');
  });

  it('reads a house wrapped under its own name', async () => {
    const panels: SourceAnswer[] = [];
    await readAskStream(
      streamOf(
        frame('scai', { scai: SCAI }),
        frame('answer', { source: 'scai', scai: SCAI, oxford: null }),
      ),
      'scai',
      { onPanel: (p) => panels.push(p) },
    );

    expect(panels[0]?.answer).toBe(SCAI.answer);
  });

  it('keeps an answer that arrived when the stream closes early', async () => {
    const answer = await readAskStream(streamOf(frame('scai', SCAI)), 'combined');

    // SCAI's answer stays on screen; Oxford's half is marked as not answered.
    expect(answer.scai?.answer).toBe(SCAI.answer);
    expect(answer.oxford).toMatchObject({ source: 'oxford', ok: false });
  });

  it('treats a stream that delivered nothing as a failure', async () => {
    await expect(
      readAskStream(streamOf(frame('stage', { stage: 'understanding' })), 'combined'),
    ).rejects.toBeInstanceOf(ChatError);
  });

  it('treats an error event as the failure it is', async () => {
    await expect(
      readAskStream(streamOf(frame('error', { message: 'both houses failed' })), 'combined'),
    ).rejects.toThrow('both houses failed');
  });
});
